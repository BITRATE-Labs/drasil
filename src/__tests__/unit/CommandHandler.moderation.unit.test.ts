import { MessageFlags, PermissionFlagsBits, User } from 'discord.js';
import { MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY } from '../../utils/detectionResponseSettings';
import { handleSlashCommandConfirmationButton } from '../../utils/slashCommandConfirmations';
import { buildHandler, configurationResponseMocks } from './commandHandlerTestHarness';
import {
  BAN_USER_CONTEXT_COMMAND_NAME,
  KICK_USER_CONTEXT_COMMAND_NAME,
} from '../../controllers/commandDefinitions';
import { MODERATION_ACTION_REASON_FIELD_ID } from '../../utils/moderationReasonForms';

const confirmLastSlashCommand = async (interaction: any): Promise<void> => {
  const reply = interaction[interaction.deferred ? 'editReply' : 'reply'].mock.calls.at(-1)?.[0];
  const confirmButton = reply.components[0].components[0];
  const customId = confirmButton.toJSON().custom_id;
  await handleSlashCommandConfirmationButton({
    customId,
    user: interaction.user,
    guildId: interaction.guildId ?? null,
    reply: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue(undefined),
    editReply: interaction.editReply,
  } as any);
};

describe('CommandHandler moderation commands (unit)', () => {
  it('offers actor-bound confirmation for reviewing an uncertain report ban', async () => {
    const { handler, securityActionService } = buildHandler();
    const interaction = {
      ...configurationResponseMocks(),
      commandName: 'review-report-ban',
      guild: { id: 'guild-1' },
      user: { id: 'moderator' },
      options: {
        getString: jest.fn((name) =>
          name === 'operation' ? 'operation-1' : 'Reviewed audit trail'
        ),
      },
      reply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
    } as any;
    await handler.handleSlashCommand(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('historical outcome remains uncertain'),
        components: expect.any(Array),
      })
    );
    expect(securityActionService.reviewUncertainReportBan).not.toHaveBeenCalled();
    await confirmLastSlashCommand(interaction);
    expect(securityActionService.reviewUncertainReportBan).toHaveBeenCalledWith(
      expect.objectContaining({ id: interaction.guild.id }),
      expect.objectContaining({ attemptToken: 'attempt-1' }),
      interaction.user,
      'Reviewed audit trail'
    );
  });

  it('does not offer a review confirmation when current permission is rejected', async () => {
    const { handler } = buildHandler({
      prepareReportBanReview: jest
        .fn()
        .mockRejectedValue(new Error('Ban Members permission is required.')),
    });
    const interaction = {
      ...configurationResponseMocks(),
      commandName: 'review-report-ban',
      guild: { id: 'guild-1' },
      user: { id: 'actor' },
      options: { getString: () => 'value' },
      reply: jest.fn().mockResolvedValue(undefined),
    } as any;
    await handler.handleSlashCommand(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Ban Members permission is required.',
    });
  });

  it('handles /audit integrity as a read-only ephemeral report', async () => {
    const auditGuild = jest.fn().mockResolvedValue({
      guildId: 'guild-1',
      checkedAt: new Date('2026-01-01T00:00:00.000Z'),
      scope: 'all',
      days: 30,
      limit: 50,
      candidateCounts: {
        pendingCases: 1,
        recentResolvedCases: 1,
        caseRoleMembers: 0,
        activeRoleQuarantines: 0,
        queueItems: 0,
      },
      findings: [
        {
          severity: 'error',
          code: 'resolved_case_missing_admin_action',
          subject: 'case ver-1',
          detail: 'Resolved case has no durable admin action row.',
          userId: 'user-1',
          verificationEventId: 'ver-1',
        },
      ],
    });
    const { handler } = buildHandler({ integrityAuditService: { auditGuild } });

    const guild = { id: 'guild-1' } as any;
    const interaction = {
      commandName: 'audit',
      guild,
      guildId: 'guild-1',
      channelId: 'channel-1',
      user: { id: 'admin-1' },
      memberPermissions: {
        has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.ManageGuild),
      },
      options: {
        getSubcommand: jest.fn().mockReturnValue('integrity'),
        getString: jest.fn((name: string) => (name === 'scope' ? 'all' : null)),
        getInteger: jest.fn((name: string) => (name === 'days' ? 30 : null)),
        getUser: jest.fn().mockReturnValue(null),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(auditGuild).toHaveBeenCalledWith(expect.objectContaining({ id: guild.id }), {
      scope: 'all',
      days: 30,
      limit: 50,
      userId: undefined,
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Moderation integrity audit complete'),
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('resolved_case_missing_admin_action'),
    });
  });

  it('handles /audit ignore-detection for users with Manage Server permission', async () => {
    const excludeDetectionFromAccounting = jest.fn().mockResolvedValue({ id: 'det-1' });
    const { handler, securityActionService } = buildHandler({ excludeDetectionFromAccounting });

    const interaction = {
      commandName: 'audit',
      guild: { id: 'guild-1' },
      channelId: 'channel-1',
      user: { id: 'admin-1' },
      memberPermissions: {
        has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.ManageGuild),
      },
      options: {
        getSubcommand: jest.fn().mockReturnValue('ignore-detection'),
        getString: jest.fn((name: string) =>
          name === 'detection-id' ? 'det-1' : 'testing false positive'
        ),
      },
      reply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleSlashCommand(interaction);

    expect(securityActionService.excludeDetectionFromAccounting).not.toHaveBeenCalled();
    await confirmLastSlashCommand(interaction);

    expect(securityActionService.excludeDetectionFromAccounting).toHaveBeenCalledWith(
      'guild-1',
      'det-1',
      interaction.user,
      'testing false positive'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Detection det-1 is now ignored for future accounting.',
    });
  });

  it('denies /ban when user lacks BanMembers permission', async () => {
    const banUser = jest.fn().mockResolvedValue(true);
    const { handler, userModerationService } = buildHandler({ banUser });

    const invoker: User = { id: 'user-1' } as User;
    const targetUser = { id: 'user-2', tag: 'target#0001' } as any;

    const guild = {
      members: {
        fetch: jest.fn().mockResolvedValue(null),
      },
    } as any;

    const interaction = {
      commandName: 'ban',
      user: invoker,
      guild,
      guildId: 'guild-1',
      memberPermissions: {
        has: jest.fn().mockReturnValue(false),
      },
      options: {
        getUser: jest.fn().mockReturnValue(targetUser),
        getString: jest.fn().mockReturnValue(null),
      },
      reply: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleSlashCommand(interaction);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'You need Ban Members permission to use this command.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('falls back to permissionsIn when memberPermissions is null', async () => {
    const banUser = jest.fn().mockResolvedValue(true);
    const getServerConfig = jest.fn().mockResolvedValue({
      settings: { [MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY]: true },
    });
    const { handler, userModerationService } = buildHandler({ banUser, getServerConfig });

    const invoker: User = { id: 'user-1' } as User;
    const targetUser = { id: 'user-2', tag: 'target#0001' } as any;
    const targetMember = { id: targetUser.id } as any;

    const permissionsIn = jest.fn().mockReturnValue({
      has: jest.fn().mockReturnValue(true),
    });
    const invokingMember = {
      permissionsIn,
    } as any;

    const guild = {
      id: 'guild-1',
      client: { user: { id: 'bot-1' } },
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        fetch: jest.fn().mockImplementation(async (id: string) => {
          if (id === invoker.id) return invokingMember;
          if (id === targetUser.id) return targetMember;
          return null;
        }),
      },
    } as any;

    const interaction = {
      commandName: 'ban',
      user: invoker,
      guild,
      guildId: 'guild-1',
      channelId: 'channel-1',
      memberPermissions: null,
      options: {
        getMember: jest.fn().mockReturnValue(targetMember),
        getUser: jest.fn().mockReturnValue(targetUser),
        getString: jest
          .fn()
          .mockImplementation((name: string) => (name === 'reason' ? 'reason' : null)),
      },
      showModal: jest.fn(),
      reply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleSlashCommand(interaction);

    expect(permissionsIn).toHaveBeenCalledWith('channel-1');
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it('allows /ban for users with BanMembers permission', async () => {
    const banUser = jest.fn().mockResolvedValue(true);
    const getServerConfig = jest.fn().mockResolvedValue({
      settings: { [MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY]: true },
    });
    const { handler, interactionHandler, userModerationService } = buildHandler({
      banUser,
      getServerConfig,
    });

    const invoker: User = { id: 'user-1' } as User;
    const targetUser = { id: 'user-2', tag: 'target#0001' } as any;
    const targetMember = { id: targetUser.id } as any;

    const guild = {
      id: 'guild-1',
      client: { user: { id: 'bot-1' } },
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        fetch: jest.fn().mockResolvedValue(targetMember),
      },
    } as any;

    const interaction = {
      commandName: 'ban',
      user: invoker,
      guild,
      guildId: 'guild-1',
      memberPermissions: {
        has: jest.fn().mockReturnValue(true),
      },
      options: {
        getMember: jest.fn().mockReturnValue(targetMember),
        getUser: jest.fn().mockReturnValue(targetUser),
        getString: jest
          .fn()
          .mockImplementation((name: string) => (name === 'reason' ? 'reason' : null)),
      },
      showModal: jest.fn(),
      reply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleSlashCommand(interaction);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const form = interaction.showModal.mock.calls[0][0].toJSON();
    await interactionHandler.handleModalSubmit({
      id: 'slash-submit',
      user: invoker,
      guildId: guild.id,
      memberPermissions: interaction.memberPermissions,
      customId: form.custom_id,
      fields: { getTextInputValue: () => 'reason' },
      deferReply: jest.fn(),
      editReply: interaction.editReply,
    } as never);
    expect(userModerationService.banUser).toHaveBeenCalledWith(
      targetMember,
      'reason',
      expect.objectContaining({ id: invoker.id })
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/banned.*user-2/i),
      })
    );
  });

  it('shows a native Ban User reason modal for Ban Members moderators', async () => {
    const { handler } = buildHandler();
    const targetUser = { id: 'user-2', tag: 'target#0001' } as any;
    const interaction = {
      commandName: BAN_USER_CONTEXT_COMMAND_NAME,
      user: { id: 'ban-mod-1' },
      targetUser,
      guild: {
        id: '98765432109876543210',
        name: 'Fictional Guild',
        client: { user: { id: 'bot-1' } },
        members: {
          me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        },
      },
      memberPermissions: {
        has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.BanMembers),
      },
      reply: jest.fn().mockResolvedValue(undefined),
      showModal: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleUserContextMenuCommand(interaction);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modalJson = interaction.showModal.mock.calls[0][0].toJSON();
    expect(modalJson.title.length).toBeLessThanOrEqual(45);
    expect(modalJson.custom_id.length).toBeLessThanOrEqual(100);
    expect(modalJson.components).toHaveLength(2);
    expect(modalJson.components[0].content).toContain('target#0001');
    expect(modalJson.components[0].content).toContain('user-2');
    expect(modalJson.components[0].content).toContain('98765432109876543210');
    expect(modalJson.components[0].content).toContain('Fictional Guild');
    expect(modalJson.components[0].content).toMatch(
      /can’t rejoin until the ban is lifted.*close all their open cases/i
    );
    expect(modalJson.components[0].content.split('\n').at(-1)).toBe(
      '-# Account ID user-2 · Server ID 98765432109876543210'
    );
    expect(modalJson.components[1].label).toBe('Reason (optional)');
    expect(modalJson.components[1].label.length).toBeLessThanOrEqual(45);
    expect(modalJson.components[1].component).toMatchObject({
      max_length: 500,
      custom_id: MODERATION_ACTION_REASON_FIELD_ID,
      required: false,
    });
  });

  it.each(['member', 'departed', 'unavailable'] as const)(
    'resolves a message author before opening a ban form with membership %s',
    async (membership) => {
      const { handler } = buildHandler();
      const author = { id: 'user-2', tag: 'target#0001' };
      const fetch = jest.fn();
      if (membership === 'member') fetch.mockResolvedValue({ id: author.id });
      else fetch.mockRejectedValue({ code: membership === 'departed' ? 10007 : 50013 });
      const interaction = {
        commandName: BAN_USER_CONTEXT_COMMAND_NAME,
        user: { id: 'ban-mod-1' },
        targetMessage: { id: 'message-1', channelId: 'channel-1', author },
        guild: {
          id: 'guild-1',
          client: { user: { id: 'bot-1' } },
          members: { me: { permissions: { has: () => true } }, fetch },
        },
        memberPermissions: {
          has: (permission: bigint) => permission === PermissionFlagsBits.BanMembers,
        },
        reply: jest.fn(),
        showModal: jest.fn(),
      };

      await handler.handleMessageContextMenuCommand(interaction as never);

      if (membership === 'unavailable') {
        expect(interaction.showModal).not.toHaveBeenCalled();
        expect(interaction.reply).toHaveBeenCalledWith({
          content: expect.stringMatching(/could not verify.*membership/i),
          flags: MessageFlags.Ephemeral,
        });
      } else {
        expect(interaction.showModal).toHaveBeenCalledTimes(1);
        const summary = interaction.showModal.mock.calls[0][0].toJSON().components[0].content;
        expect(summary).toContain(author.id);
        expect(summary).toContain('guild-1');
        if (membership === 'departed')
          expect(summary).toMatch(/already left.*ban this account by ID/i);
        else expect(summary).not.toMatch(/by ID|already left/i);
      }
      expect(fetch).toHaveBeenCalledWith({ user: author.id, force: true });
    }
  );

  it('shows a native Kick User message reason modal for Kick Members moderators', async () => {
    const { handler } = buildHandler();
    const targetUser = { id: '12345678901234567890', tag: 'target#0001' } as any;
    const targetMember = { id: targetUser.id } as any;
    const targetMessage = {
      id: '21345678901234567890',
      channelId: '31345678901234567890',
      author: targetUser,
    } as any;
    const interaction = {
      commandName: KICK_USER_CONTEXT_COMMAND_NAME,
      user: { id: 'kick-mod-1' },
      targetMessage,
      guild: {
        id: 'guild-1',
        client: { user: { id: 'bot-1' } },
        members: {
          me: { permissions: { has: jest.fn().mockReturnValue(true) } },
          fetch: jest.fn().mockResolvedValue(targetMember),
        },
      },
      memberPermissions: {
        has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.KickMembers),
      },
      reply: jest.fn().mockResolvedValue(undefined),
      showModal: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleMessageContextMenuCommand(interaction);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modalJson = interaction.showModal.mock.calls[0][0].toJSON();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(modalJson.custom_id.length).toBeLessThanOrEqual(100);
    expect(modalJson.components[0].content).toContain('12345678901234567890');
    expect(modalJson.components[0].content).toMatch(/removed from the server but can rejoin/i);
    expect(modalJson.components[1].component).toMatchObject({
      custom_id: MODERATION_ACTION_REASON_FIELD_ID,
      required: false,
    });
  });
});

describe('accounting slash execution authority', () => {
  it.each(['ignore-detection', 'restore-detection'])(
    'rechecks Manage Server after opening %s confirmation',
    async (subcommand) => {
      let permissions = PermissionFlagsBits.ManageGuild;
      const f = buildHandler({
        caseAuthority: {
          async loadFresh(guildId, userId) {
            return {
              guildId,
              userId,
              present: true,
              owner: false,
              permissions: permissions.toString(),
              roleIds: [],
            };
          },
        },
      });
      const interaction = {
        id: `audit-${subcommand}`,
        commandName: 'audit',
        guild: { id: 'guild-1' },
        guildId: 'guild-1',
        user: { id: 'moderator' },
        memberPermissions: { has: () => true },
        options: {
          getSubcommand: () => subcommand,
          getString: (name: string) => (name === 'detection-id' ? 'det-1' : 'Reviewed'),
        },
        reply: jest.fn(),
        editReply: jest.fn(),
      } as any;
      await f.handler.handleSlashCommand(interaction);
      permissions = PermissionFlagsBits.ModerateMembers;
      await confirmLastSlashCommand(interaction);
      expect(f.securityActionService.excludeDetectionFromAccounting).not.toHaveBeenCalled();
      expect(f.securityActionService.restoreDetectionAccounting).not.toHaveBeenCalled();
    }
  );
});
