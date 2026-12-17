import type { BotApplication } from '../../application/createBotApplication';
import { buildCaseApplication } from './caseApplicationTestHarness';
import {
  ButtonInteraction,
  ChannelType,
  Guild,
  GuildMember,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  StringSelectMenuInteraction,
  User,
} from 'discord.js';
import { InteractionHandler } from '../../controllers/InteractionHandler';
import {
  RoleQuarantineSnapshotPurpose,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { SETUP_VERIFICATION_MODAL_ID } from '../../constants/setupVerificationWizard';
import { buildAccountQuarantinePreviewFingerprint } from '../../utils/accountQuarantinePreview';
import { buildAdminActionCustomId } from '../../utils/adminActionCustomIds';
import type { AccountQuarantinePreview } from '../../services/AccountQuarantineService';
import type { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { setupDiagnostics } from '../fakes/setupDiagnostics';
import { buttonWithReplies, selectWithReplies } from '../fakes/interactionReplies';
import { enabledLockdown } from '../fakes/caseRoleLockdown';

export const handlerApplications = new WeakMap<InteractionHandler, BotApplication>();

export function buildHandler(
  ...args: ConstructorParameters<typeof InteractionHandler>
): InteractionHandler {
  args[14] ??= {
    findById: jest.fn(async (id: string) => ({ id, server_id: 'guild-1', user_id: 'user-1' })),
  } as unknown as IDetectionEventsRepository;
  if (!args[12])
    args[12] = buildCaseApplication({
      client: args[0],
      captchaChallengeService: args[16] ?? null,
      threadManager: args[6],
      notificationManager: args[1],
      setupDiagnosticsService: args[8],
      accountQuarantineService: args[15] ?? null,
      configService: args[4],
      verificationEventRepository: args[5],
      securityActionService: args[3],
      userModerationService: args[2],
      roleGateService: args[13] ?? null,
      detectionEventsRepository: args[14],
    });
  const handler = new InteractionHandler(...args);
  handlerApplications.set(handler, args[12]);
  return handler;
}

export const buildMember = (
  guildId: string,
  userId: string,
  displayName = 'test-user'
): GuildMember =>
  ({
    id: userId,
    guild: { id: guildId, roles: { cache: new Map() } } as unknown as Guild,
    displayName,
    nickname: displayName,
    user: {
      id: userId,
      username: displayName,
      tag: `${displayName}#0001`,
    } as User,
    permissions: { has: jest.fn().mockReturnValue(false) },
  }) as unknown as GuildMember;

export const buildGuildMemberFetchMock = (): jest.Mock =>
  jest.fn(async (query: string | { user?: string | string[] }) => {
    if (typeof query === 'string') {
      return buildMember('guild-1', query);
    }

    if (typeof query.user === 'string') return buildMember('guild-1', query.user);
    const userIds = Array.isArray(query.user) ? query.user : [];
    return new Map(userIds.map((userId) => [userId, buildMember('guild-1', userId)]));
  });

export const buildInteraction = (
  customId: string,
  guildId: string,
  user: User
): ButtonInteraction => {
  const interaction = buttonWithReplies({
    id: 'interaction-1',
    message: { id: 'message-ver-1' },
    channelId: 'admin-text-channel',
    customId,
    guildId,
    channel: { id: 'channel-1', type: ChannelType.GuildText },
    user,
  });
  return interaction as unknown as ButtonInteraction;
};

export const buildSetupInteraction = (getTextInputValue: jest.Mock): ModalSubmitInteraction =>
  ({
    customId: SETUP_VERIFICATION_MODAL_ID,
    guildId: 'guild-1',
    user: { id: 'admin-1' },
    fields: { getTextInputValue },
    reply: jest.fn().mockResolvedValue(undefined),
    deferReply: jest.fn().mockResolvedValue(undefined),
    editReply: jest.fn().mockResolvedValue(undefined),
  }) as unknown as ModalSubmitInteraction;

export const issueModerationModal = async (
  handler: InteractionHandler,
  interaction: ModalSubmitInteraction,
  action: 'ban' | 'kick' | 'observed_ban' | 'observed_kick' = 'ban',
  userId = 'user-1'
): Promise<string> => {
  const source = action.startsWith('observed_')
    ? buildAdminActionCustomId(action, 'observed', userId, 'det-1')
    : buildAdminActionCustomId(action, 'case', userId, undefined, 'ver-1');
  if (!interaction.guildId) throw new Error('Expected a guild moderation interaction');
  const button = buildInteraction(source, interaction.guildId, interaction.user);
  Object.assign(button, { memberPermissions: interaction.memberPermissions });
  await handler.handleButtonInteraction(button);
  expect(button.showModal).toHaveBeenCalledTimes(1);
  expect(button.update).not.toHaveBeenCalled();
  const modal = (button.showModal as jest.Mock).mock.calls[0][0].toJSON();
  Object.assign(interaction, { customId: modal.custom_id });
  return modal.components[0].content;
};

export const buildSelectInteraction = (
  customId: string,
  values: string[],
  guildId: string,
  user: User
): StringSelectMenuInteraction => {
  const interaction = selectWithReplies({
    customId,
    values,
    guildId,
    user,
  });
  return interaction as unknown as StringSelectMenuInteraction;
};

export const grantInteractionPermissions = (
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction
): void => {
  Object.assign(interaction, {
    memberPermissions: { has: jest.fn().mockReturnValue(true) },
  });
};

export const grantOnlyModerationPermission = (
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction
): void => {
  Object.assign(interaction, {
    memberPermissions: {
      has: jest.fn(
        (permission: bigint) =>
          permission === PermissionFlagsBits.ManageGuild ||
          permission === PermissionFlagsBits.ModerateMembers
      ),
    },
  });
};

export const grantOnlyBanMembersPermission = (
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction
): void => {
  Object.assign(interaction, {
    memberPermissions: {
      has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.BanMembers),
    },
  });
};

export const grantOnlyKickMembersPermission = (
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction
): void => {
  Object.assign(interaction, {
    memberPermissions: {
      has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.KickMembers),
    },
  });
};

export const buildNoIssueSetupDiagnosticsService = (): any => ({
  validateGuildSetup: jest.fn(),
  validateSetupCandidate: jest.fn().mockResolvedValue(setupDiagnostics()),
});

export const buildVerificationEvent = (
  id: string,
  userId: string,
  updatedAt = new Date('2026-06-01T00:00:00.000Z')
): VerificationEvent => ({
  id,
  server_id: 'guild-1',
  user_id: userId,
  detection_event_id: null,
  thread_id: `thread-${id}`,
  private_evidence_thread_id: null,
  notification_channel_id: null,
  notification_message_id: `message-${id}`,
  status: VerificationStatus.PENDING,
  case_revision: 0,
  created_at: updatedAt,
  updated_at: updatedAt,
  resolved_at: null,
  resolved_by: null,
  notes: null,
  metadata: null,
});

export const readyAccountQuarantinePreview: AccountQuarantinePreview = {
  enabled: true,
  caseRoleId: 'case-role-1',
  canContain: true,
  rolePreview: {
    purpose: RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
    originalRoleIds: ['role-1'],
    plannedRoleIds: ['role-1'],
    privilegedRoleIds: [],
    skippedRoles: [],
  },
  lockdown: {
    ...enabledLockdown(new Date('2026-08-18T12:00:00.000Z')),
  },
  memberAudit: {
    memberId: 'user-1',
    bypasses: [],
    retainedPrivilegedRoleIds: [],
    retainedAdministratorRoleIds: [],
    unremovablePrivilegeReasons: [],
  },
};

export const buildAccountQuarantineModalCustomId = (
  handler: InteractionHandler,
  event: VerificationEvent,
  preview: AccountQuarantinePreview = readyAccountQuarantinePreview
): string => {
  const fingerprint = buildAccountQuarantinePreviewFingerprint(preview, {
    adminNotificationReady: false,
    recoveryThreadId: event.thread_id,
    recoveryThreadReady: false,
  });
  const application = handlerApplications.get(handler);
  if (!application) throw new Error('Missing application for interaction handler');
  if (!event.user_id) throw new Error('Missing quarantine target');
  application.quarantineRuntime.previews.record({
    guildId: event.server_id,
    actorId: 'admin-1',
    caseId: event.id,
    targetUserId: event.user_id,
    fingerprint,
    expiresAt: Date.now() + 600000,
  });
  return `verification:qa:${event.user_id}:${event.id}:${fingerprint.slice(0, 20)}`;
};

export function guildMembersWithAccess(allowed: boolean) {
  return {
    fetch: jest
      .fn()
      .mockResolvedValue({ permissions: { has: jest.fn().mockReturnValue(allowed) } }),
  };
}
