import {
  operationConfirmationCommand,
  type ConfirmationBinding,
  type CaseThreadClosureSweepReport,
} from '@drasil/application';
import { requireOperationsOutcome } from '../application/adapters/operations';
import {
  normalizeIntegrityAuditScope,
  clampIntegrityAuditDays,
  clampIntegrityAuditLimit,
} from '../utils/integrityAuditSettings';
import { requireDetectionOutcome } from '../application/adapters/detections';
import type { BotApplication } from '../application/createBotApplication';
import { createDiscordActionContext } from '../application/context';
import { requireCaseOutcome } from '../application/adapters/cases';
import {
  ButtonStyle,
  ChatInputCommandInteraction,
  Guild,
  MessageContextMenuCommandInteraction,
  MessageFlags,
  PermissionFlagsBits,
  UserContextMenuCommandInteraction,
} from 'discord.js';
import { IConfigService } from '../config/ConfigService';
import { ICaseThreadClosureSweepService } from '../services/CaseThreadClosureSweepService';
import { IIntegrityAuditService } from '../services/IntegrityAuditService';
import { ISecurityActionService } from '../services/SecurityActionService';
import { getDetectionResponseSettings } from '../utils/detectionResponseSettings';
import { moderationIdentity, type ModeratorUserAction } from '../utils/moderationReasonForms';
import { BanTargetError } from '../services/UserModerationService';
import { getDiscordErrorCode } from '../utils/discordErrors';
import { requestSlashCommandConfirmation } from '../utils/slashCommandConfirmations';
import {
  formatIntegrityAuditReport,
  formatThreadClosureSweepReport,
} from './moderationAuditReports';
import {
  type ModerationCommandInteraction,
  banTargetError,
  banReasonError,
  canUseModeratorAction,
  hasChannelPermission,
  hasGuildPermission,
  isProtectedTarget,
  checkContextTarget,
} from './moderationCommandAccess';

type ReplyGuildInstallRequired = (interaction: ModerationCommandInteraction) => Promise<void>;

export class ModerationCommandHandler {
  public constructor(
    private readonly configService: IConfigService,
    private readonly securityActionService: ISecurityActionService,
    private readonly replyGuildInstallRequired: ReplyGuildInstallRequired,
    private readonly integrityAuditService?: IIntegrityAuditService,
    private readonly caseThreadClosureSweepService?: ICaseThreadClosureSweepService,
    private readonly application?: BotApplication
  ) {}

  public async handleReviewReportBanCommand(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    const guild = interaction.guild;
    if (!guild) {
      await this.replyGuildInstallRequired(interaction);
      return;
    }
    const operationId = interaction.options.getString('operation', true);
    const reason = interaction.options.getString('reason', true).trim();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (!reason) throw new Error('A review reason is required.');
      if (!this.application) throw new Error('Detection application is unavailable.');
      const context = createDiscordActionContext({
        guildId: guild.id,
        userId: interaction.user.id,
        requestId: interaction.id,
      });
      const prepared = requireDetectionOutcome(
        await this.application.detections.execute(context, {
          kind: 'prepare_report_ban_review',
          operationId,
        })
      );
      if (prepared.kind !== 'prepare_report_ban_review')
        throw new Error('Review outcome mismatch.');
      const reference = prepared.reference;
      await requestSlashCommandConfirmation(interaction, {
        message: `Review operation ${operationId} for user ${reference.targetUserId}? If no current ban exists, release its claims. The historical outcome remains uncertain. This does not ban or unban anyone. Reason: ${reason}`,
        confirmLabel: 'Record Review',
        confirmStyle: ButtonStyle.Primary,
        execute: async (button) => {
          await button.update({
            content: 'Checking current ban and operation ownership...',
            components: [],
          });
          try {
            if (!this.application) throw new Error('Detection application is unavailable.');
            const reviewContext = { ...context, requestId: button.id };
            const command = { kind: 'review_uncertain_report_ban' as const, ...reference, reason };
            this.application.caseConfirmations.recordVerified(reviewContext, command);
            requireDetectionOutcome(
              await this.application.detections.execute(reviewContext, command)
            );
            await button.editReply({
              content:
                'Review recorded: no current ban, historical outcome uncertain. Matching claims released. Any later ban requires a new explicit action.',
            });
          } catch (error) {
            await button.editReply({
              content: error instanceof Error ? error.message : 'Could not record review.',
            });
          }
        },
      });
    } catch (error) {
      await interaction.editReply({
        content: error instanceof Error ? error.message : 'Could not prepare review.',
      });
    }
  }

  private async fetchBanTarget(
    interaction: ChatInputCommandInteraction,
    guild: Guild,
    rawId: string
  ): Promise<UserContextMenuCommandInteraction['targetUser'] | null> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      return await guild.client.users.fetch(rawId, { force: true });
    } catch (error) {
      await interaction.editReply({
        content:
          getDiscordErrorCode(error) === 10013
            ? 'No Discord user exists with that ID.'
            : 'Could not look up that Discord user. No ban was attempted.',
      });
      return null;
    }
  }

  public async handleBanCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const targetUser = interaction.options.getUser('user');
    const rawId = interaction.options.getString('user-id')?.trim();
    const targetError = banTargetError(targetUser, rawId);
    if (targetError) {
      await interaction.reply({ content: targetError, flags: MessageFlags.Ephemeral });
      return;
    }

    const providedReason = interaction.options.getString('reason')?.trim() || undefined;
    const guild = interaction.guild;
    if (!guild) {
      await this.replyGuildInstallRequired(interaction);
      return;
    }

    if (!(await hasChannelPermission(interaction, guild, PermissionFlagsBits.BanMembers))) {
      await interaction.reply({
        content: 'You need Ban Members permission to use this command.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!(await canUseModeratorAction(this.configService, guild, 'ban'))) {
      await interaction.reply({
        content:
          'Drasil ban actions are disabled for this server or the bot lacks Ban Members permission.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const serverConfig = await this.configService.getServerConfig(guild.id);
    const settings = getDetectionResponseSettings(serverConfig.settings);
    const reasonError = banReasonError(
      rawId,
      providedReason,
      settings.moderatorBanActionRequiresReason
    );
    if (reasonError) {
      await interaction.reply({ content: reasonError, flags: MessageFlags.Ephemeral });
      return;
    }

    const target = rawId ? await this.fetchBanTarget(interaction, guild, rawId) : targetUser;
    if (!target) return;
    if (isProtectedTarget(interaction, guild, target)) {
      const response = { content: 'You cannot ban yourself, the server owner or Drasil.' };
      if (interaction.deferred) await interaction.editReply(response);
      else await interaction.reply({ ...response, flags: MessageFlags.Ephemeral });
      return;
    }

    if (!rawId) {
      if (!this.application) throw new Error('Case application is unavailable.');
      await this.application.moderationForms.show(
        interaction,
        {
          guildId: guild.id,
          action: 'ban',
          targetUserId: target.id,
          source: { kind: 'native', intent: 'slash_command', selectedMessage: null },
        },
        {
          guildName: guild.name,
          targetName: target.tag,
          reasonRequired: settings.moderatorBanActionRequiresReason,
          initialReason: providedReason,
          departed: interaction.options.getMember('user') === null,
        }
      );
      return;
    }

    await requestSlashCommandConfirmation(interaction, {
      confirmation: { action: 'ban_user', targetId: target.id },
      message: `Ban ${moderationIdentity(target.id, target.tag)} by ID from ${moderationIdentity(guild.id, guild.name)}? They won’t be able to join, even if they’ve never been a member. Drasil will close all their open cases on this server.`,
      confirmLabel: 'Ban by ID',
      confirmStyle: ButtonStyle.Danger,
      execute: async (buttonInteraction, evidence) => {
        await buttonInteraction.update({ content: `Banning ${target.tag}...`, components: [] });
        try {
          if (!this.application) throw new Error('Case application is unavailable.');
          const context = createDiscordActionContext({
            guildId: guild.id,
            userId: interaction.user.id,
            requestId: buttonInteraction.id,
          });
          const command = {
            kind: 'ban_user',
            intent: 'slash_command',
            targetUserId: target.id,
            reason: providedReason ?? null,
            selectedMessage: null,
          } as const;
          if (!evidence) throw new Error('Confirmation is unavailable.');
          this.application.caseConfirmations.recordVerified(context, command, evidence);
          const outcome = requireCaseOutcome(
            await this.application.cases.execute(context, command)
          );
          if (outcome.kind !== 'ban_user' || !outcome.succeeded)
            throw new Error('Ban did not complete.');
          await buttonInteraction.editReply({ content: `User ${target.tag} has been banned.` });
        } catch (error) {
          console.error('Failed to ban user via command.', {
            requestId: buttonInteraction.id,
            code: getDiscordErrorCode(error),
          });
          await buttonInteraction.editReply({
            content:
              error instanceof BanTargetError
                ? error.message
                : getDiscordErrorCode(error) === 10013
                  ? 'No Discord user exists with that ID.'
                  : getDiscordErrorCode(error) === 50013
                    ? 'Discord denied the ban. Check Drasil permissions and role hierarchy.'
                    : `Ban outcome for ${target.tag} (${target.id}) could not be confirmed. Check the current ban and audit log before submitting another ban.`,
          });
        }
      },
    });
  }

  public async handleBanUserContextCommand(
    interaction: UserContextMenuCommandInteraction
  ): Promise<void> {
    await this.handleModerationUserContextCommand(interaction, 'ban');
  }

  public async handleKickUserContextCommand(
    interaction: UserContextMenuCommandInteraction
  ): Promise<void> {
    await this.handleModerationUserContextCommand(interaction, 'kick');
  }

  public async handleBanMessageContextCommand(
    interaction: MessageContextMenuCommandInteraction
  ): Promise<void> {
    await this.handleModerationMessageContextCommand(interaction, 'ban');
  }

  public async handleKickMessageContextCommand(
    interaction: MessageContextMenuCommandInteraction
  ): Promise<void> {
    await this.handleModerationMessageContextCommand(interaction, 'kick');
  }

  private async handleModerationUserContextCommand(
    interaction: UserContextMenuCommandInteraction,
    action: ModeratorUserAction
  ): Promise<void> {
    const guild = interaction.guild;
    if (!guild) {
      await this.replyGuildInstallRequired(interaction);
      return;
    }

    await this.showModerationActionReasonModal(interaction, guild, action, interaction.targetUser);
  }

  private async handleModerationMessageContextCommand(
    interaction: MessageContextMenuCommandInteraction,
    action: ModeratorUserAction
  ): Promise<void> {
    const guild = interaction.guild;
    if (!guild) {
      await this.replyGuildInstallRequired(interaction);
      return;
    }

    await this.showModerationActionReasonModal(
      interaction,
      guild,
      action,
      interaction.targetMessage.author,
      interaction.targetMessage.channelId,
      interaction.targetMessage.id
    );
  }

  private async showModerationActionReasonModal(
    interaction: UserContextMenuCommandInteraction | MessageContextMenuCommandInteraction,
    guild: Guild,
    action: ModeratorUserAction,
    targetUser: UserContextMenuCommandInteraction['targetUser'],
    sourceChannelId?: string,
    sourceMessageId?: string
  ): Promise<void> {
    if (isProtectedTarget(interaction, guild, targetUser)) {
      await interaction.reply({
        content: `You cannot ${action} yourself, the server owner or Drasil.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const requiredPermission =
      action === 'ban' ? PermissionFlagsBits.BanMembers : PermissionFlagsBits.KickMembers;
    const permissionName = action === 'ban' ? 'Ban Members' : 'Kick Members';
    const hasPermission = await hasGuildPermission(interaction, guild, requiredPermission);
    if (!hasPermission) {
      await interaction.reply({
        content: `You need ${permissionName} permission to ${action} a user.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!(await canUseModeratorAction(this.configService, guild, action))) {
      await interaction.reply({
        content:
          action === 'ban'
            ? 'Drasil ban actions are disabled for this server or the bot lacks Ban Members permission.'
            : 'Drasil kick actions are disabled for this server or the bot lacks Kick Members permission.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const membership = await checkContextTarget(
      interaction,
      guild,
      action,
      targetUser,
      sourceMessageId
    );
    if (!membership.allowed) {
      await interaction.reply({ content: membership.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const { departed } = membership;

    const serverConfig = await this.configService.getServerConfig(guild.id);
    const settings = getDetectionResponseSettings(serverConfig.settings);
    const reasonRequired =
      action === 'ban'
        ? settings.moderatorBanActionRequiresReason
        : settings.moderatorKickActionRequiresReason;
    if (!this.application) throw new Error('Case application is unavailable.');
    await this.application.moderationForms.show(
      interaction,
      {
        guildId: guild.id,
        action,
        targetUserId: targetUser.id,
        source: {
          kind: 'native',
          intent: 'native_action',
          selectedMessage:
            sourceChannelId && sourceMessageId
              ? { channelId: sourceChannelId, messageId: sourceMessageId }
              : null,
        },
      },
      {
        guildName: guild.name,
        targetName: targetUser.tag,
        reasonRequired,
        departed,
      }
    );
  }

  public async handleAuditCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild;
    if (!guild) {
      await this.replyGuildInstallRequired(interaction);
      return;
    }

    if (!(await hasChannelPermission(interaction, guild, PermissionFlagsBits.ManageGuild))) {
      await interaction.reply({
        content: 'You need Manage Server permission to audit detection accounting.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const subcommand = interaction.options.getSubcommand(true);
    if (subcommand === 'integrity') {
      await this.handleIntegrityAuditCommand(interaction, guild);
      return;
    }

    if (subcommand === 'close-resolved-threads') {
      await this.handleCloseResolvedThreadsCommand(interaction, guild);
      return;
    }

    const detectionEventId = interaction.options.getString('detection-id', true).trim();
    const reason = interaction.options.getString('reason')?.trim() || undefined;

    if (subcommand !== 'ignore-detection' && subcommand !== 'restore-detection') {
      await interaction.reply({
        content: 'Unsupported /audit subcommand.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!this.application) throw new Error('Detection application is unavailable.');
    const detection = await this.application.detectionRuntime.findDetection(detectionEventId);
    if (!detection) {
      await interaction.reply({
        content: `Detection ${detectionEventId} was not found or is not auditable from this server.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const isRestore = subcommand === 'restore-detection';
    await requestSlashCommandConfirmation(interaction, {
      message: `${isRestore ? 'Restore' : 'Ignore'} detection ${detectionEventId} for future accounting?`,
      confirmLabel: isRestore ? 'Restore Detection' : 'Ignore Detection',
      confirmStyle: isRestore ? ButtonStyle.Success : ButtonStyle.Danger,
      execute: async (buttonInteraction) => {
        await buttonInteraction.update({
          content: `${isRestore ? 'Restoring' : 'Ignoring'} detection ${detectionEventId}...`,
          components: [],
        });
        try {
          if (!this.application) throw new Error('Detection application is unavailable.');
          const context = createDiscordActionContext({
            guildId: guild.id,
            userId: interaction.user.id,
            requestId: buttonInteraction.id,
          });
          const command = {
            kind: isRestore
              ? ('restore_detection_accounting' as const)
              : ('ignore_detection_accounting' as const),
            targetUserId: detection.targetUserId,
            detectionEventId,
            reason: reason ?? null,
          };
          this.application.caseConfirmations.recordVerified(context, command);
          const outcome = requireDetectionOutcome(
            await this.application.detections.execute(context, command)
          );
          if (
            outcome.kind !== 'restore_detection_accounting' &&
            outcome.kind !== 'ignore_detection_accounting'
          )
            throw new Error('Accounting outcome mismatch.');
          const updatedDetection = outcome.succeeded;
          await buttonInteraction.editReply({
            content: updatedDetection
              ? isRestore
                ? `Detection ${detectionEventId} now counts toward future accounting again.`
                : `Detection ${detectionEventId} is now ignored for future accounting.`
              : `Detection ${detectionEventId} was not found or is not auditable from this server.`,
          });
        } catch (error) {
          console.error(`Failed to audit detection ${detectionEventId}:`, error);
          await buttonInteraction.editReply({
            content: 'Failed to update detection accounting. Please try again later.',
          });
        }
      },
    });
  }

  public async handleFlagUserCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild;
    if (!guild) {
      await this.replyGuildInstallRequired(interaction);
      return;
    }

    const member = await guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member || !member.permissions.has(PermissionFlagsBits.Administrator)) {
      await interaction.reply({
        content: 'You need administrator permissions to use this command.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const targetUser = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason');

    const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember) {
      await interaction.reply({
        content: `Could not find user ${targetUser.tag} in this server.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await requestSlashCommandConfirmation(interaction, {
      message: `Flag ${targetUser.tag} and restrict them pending moderator review?`,
      confirmLabel: 'Flag User',
      confirmStyle: ButtonStyle.Danger,
      execute: async (buttonInteraction) => {
        await buttonInteraction.update({
          content: `Flagging ${targetUser.tag}...`,
          components: [],
        });
        try {
          if (!this.application) throw new Error('Case application is unavailable.');
          const context = createDiscordActionContext({
            guildId: guild.id,
            userId: interaction.user.id,
            requestId: buttonInteraction.id,
          });
          const command = {
            kind: 'manual_flag_user',
            targetUserId: targetUser.id,
            reason: reason ?? null,
          } as const;
          this.application.caseConfirmations.recordVerified(context, command);
          requireCaseOutcome(await this.application.cases.execute(context, command));
          await buttonInteraction.editReply({
            content: `Flag request for ${targetUser.tag} received. Initiating verification process...`,
          });
        } catch (error) {
          console.error('Failed to manually flag user:', error);
          await buttonInteraction.editReply({
            content: `Failed to flag ${targetUser.tag}. Please try again later.`,
          });
        }
      },
    });
  }

  private async handleIntegrityAuditCommand(
    interaction: ChatInputCommandInteraction,
    guild: Guild
  ): Promise<void> {
    if (!this.integrityAuditService) {
      await interaction.reply({
        content: 'Integrity audit is not available in this runtime.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
      if (!this.application) throw new Error('Operations application is unavailable.');
      const outcome = requireOperationsOutcome(
        await this.application.operations.execute(
          createDiscordActionContext({
            guildId: guild.id,
            userId: interaction.user.id,
            requestId: interaction.id,
          }),
          {
            kind: 'audit_integrity',
            scope: normalizeIntegrityAuditScope(interaction.options.getString('scope')),
            days: clampIntegrityAuditDays(interaction.options.getInteger('days')),
            limit: clampIntegrityAuditLimit(interaction.options.getInteger('limit')),
            userId: interaction.options.getUser('user')?.id ?? null,
          }
        )
      );
      if (outcome.kind !== 'audit_integrity') throw new Error('Operation outcome mismatch.');
      const report = outcome.report;

      await interaction.editReply({ content: formatIntegrityAuditReport(report) });
    } catch (error) {
      console.error(`Failed to run integrity audit for guild ${guild.id}:`, error);
      await interaction.editReply({
        content: 'Failed to run the integrity audit. No repair actions were applied.',
      });
    }
  }

  private async handleCloseResolvedThreadsCommand(
    interaction: ChatInputCommandInteraction,
    guild: Guild
  ): Promise<void> {
    const caseThreadClosureSweepService = this.caseThreadClosureSweepService;
    if (!caseThreadClosureSweepService) {
      await interaction.reply({
        content: 'Resolved-thread sweep is not available in this runtime.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const execute = interaction.options.getBoolean('execute') === true;
    const days = interaction.options.getInteger('days') ?? 30;
    const limit = interaction.options.getInteger('limit') ?? 100;
    const userId = interaction.options.getUser('user')?.id ?? null;
    const command = {
      kind: 'close_resolved_case_threads',
      intent: 'guild_audit',
      execute,
      days,
      limit,
      userId,
    } as const;
    const context = createDiscordActionContext({
      guildId: guild.id,
      userId: interaction.user.id,
      requestId: interaction.id,
    });
    const confirmation = operationConfirmationCommand(context, command);
    const runSweep = async (
      requestId: string,
      evidence?: ConfirmationBinding | null
    ): Promise<CaseThreadClosureSweepReport> => {
      if (!this.application) throw new Error('Operations application is unavailable.');
      const executionContext = { ...context, requestId };
      if (execute) {
        if (!evidence) throw new Error('Thread closure confirmation is unavailable.');
        this.application.caseConfirmations.recordVerified(
          executionContext,
          operationConfirmationCommand(executionContext, command),
          evidence
        );
      }
      const outcome = requireOperationsOutcome(
        await this.application.operations.execute(executionContext, command)
      );
      if (outcome.kind !== 'close_resolved_case_threads')
        throw new Error('Operation outcome mismatch.');
      return outcome.report;
    };

    if (!execute) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const report = await runSweep(interaction.id);
      await interaction.editReply({ content: formatThreadClosureSweepReport(report) });
      return;
    }

    await requestSlashCommandConfirmation(interaction, {
      confirmation: { action: command.kind, targetId: confirmation.operationId },
      message: `Close resolved case threads that are still open? This will inspect up to ${limit} resolved case(s) from the last ${days} day(s).`,
      confirmLabel: 'Close Threads',
      confirmStyle: ButtonStyle.Danger,
      execute: async (buttonInteraction, evidence) => {
        await buttonInteraction.update({
          content: 'Closing resolved case threads...',
          components: [],
        });
        const report = await runSweep(buttonInteraction.id, evidence);
        await buttonInteraction.editReply({ content: formatThreadClosureSweepReport(report) });
      },
    });
  }
}
