import { PermissionFlagsBits, type Guild, type User, type GuildMember } from 'discord.js';
import type { IThreadManager, VerificationThreadRepairResult } from '../../services/ThreadManager';

export function memberIdentity(guildId: string, userId: string) {
  return {
    id: userId,
    guild: { id: guildId } as Guild,
    user: { id: userId, username: 'test-user', tag: 'test-user#0001' } as User,
  };
}

export function caseNotificationMocks() {
  return {
    setupVerificationChannel: jest.fn().mockResolvedValue('channel-1'),
    handleHistoryButtonClick: jest.fn().mockResolvedValue(true),
    updateNotificationButtons: jest.fn().mockResolvedValue(undefined),
    logActionToMessage: jest.fn().mockResolvedValue(true),
    notifyAccountQuarantineAttention: jest.fn().mockResolvedValue(true),
    updateVerificationThreadAnalysis: jest.fn().mockResolvedValue(true),
    notifyVerificationThreadUserResponse: jest.fn().mockResolvedValue(true),
    mirrorVerificationThreadMessageToEvidenceThread: jest.fn().mockResolvedValue(false),
    markObservedDetectionActionTaken: jest.fn().mockResolvedValue(true),
    restoreObservedDetectionActions: jest.fn().mockResolvedValue(true),
  };
}

export function captchaDeliveryMocks() {
  return {
    sendCaptchaChallenge: jest.fn().mockResolvedValue('captcha-message-1'),
    sendCaptchaStatus: jest.fn().mockResolvedValue(true),
    retractCaptchaChallenge: jest.fn().mockResolvedValue(true),
  };
}

export function existingThreadRepairMock(
  threadId: string
): jest.MockedFunction<IThreadManager['repairVerificationThread']> {
  return jest.fn().mockResolvedValue({
    threadId,
    threadCreated: false,
    userAdded: true,
    promptSent: true,
    promptAlreadyPresent: false,
  } satisfies VerificationThreadRepairResult);
}

export function threadMaintenanceMocks() {
  return {
    activateReportIntakeThread: jest.fn().mockResolvedValue(true),
    retireReportConfirmationPrompts: jest.fn().mockResolvedValue(undefined),
    repairVerificationThread: existingThreadRepairMock('thread-1'),
    closeResolvedVerificationThreads: jest
      .fn()
      .mockResolvedValue({ closedAny: false, results: [] }),
  };
}

export function userModerationManagers() {
  return {
    roleManager: {
      getCaseRoleId: jest.fn().mockResolvedValue('case-role'),
      assertSafeCaseRole: jest.fn().mockResolvedValue(undefined),
      assignCaseRole: jest.fn().mockResolvedValue(true),
      removeCaseRole: jest.fn().mockResolvedValue(true),
    },
    notificationManager: {
      upsertSuspiciousUserNotification: jest.fn().mockResolvedValue({}),
      ...caseNotificationMocks(),
      updateCaptchaChallengePresentation: jest.fn().mockResolvedValue(true),
      upsertObservedDetectionNotification: jest.fn().mockResolvedValue({}),
    },
    threadManager: userModerationThreadMocks(),
  };
}

function userModerationThreadMocks(): jest.Mocked<IThreadManager> {
  return {
    ...threadMaintenanceMocks(),
    ...captchaDeliveryMocks(),
    createVerificationThread: jest.fn().mockResolvedValue({}),
    createReportReviewThread: jest.fn().mockResolvedValue({}),
    createPrivateEvidenceThread: jest.fn().mockResolvedValue({}),
    createObservedEvidenceThread: jest.fn().mockResolvedValue({}),
    createReportIntakeThread: jest.fn().mockResolvedValue({}),
    resolveVerificationThread: jest.fn().mockResolvedValue(true),
    reopenVerificationThread: jest.fn().mockResolvedValue(true),
  };
}

export function moderationActionMocks() {
  return {
    verifyUser: jest.fn().mockResolvedValue(true),
    resolveCaptchaCase: jest.fn().mockResolvedValue({ status: 'resolved' }),
    closeCaseNoAction: jest.fn().mockResolvedValue(1),
    kickUser: jest.fn().mockResolvedValue(true),
    banUser: jest.fn().mockResolvedValue(true),
    banUserById: jest.fn().mockResolvedValue(true),
    syncAlreadyBannedUser: jest.fn().mockResolvedValue(1),
    recordMemberLeftGuild: jest.fn().mockResolvedValue(0),
    findLatestKickOutcome: jest.fn().mockResolvedValue(null),
    recordObservedDiscordKick: jest.fn().mockResolvedValue(0),
    recordObservedDiscordBan: jest.fn().mockResolvedValue(0),
  };
}

export function withModerationPermission(member: GuildMember): GuildMember {
  return {
    ...member,
    permissions: {
      has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.ModerateMembers),
    },
  } as unknown as GuildMember;
}

export function caseThreadMocks() {
  return {
    ...threadMaintenanceMocks(),
    ...captchaDeliveryMocks(),
    createVerificationThread: jest
      .fn()
      .mockResolvedValue({ id: 'thread-1', url: 'https://discord.com/channels/thread-1' } as any),
    createReportReviewThread: jest
      .fn()
      .mockResolvedValue({ id: 'thread-1', url: 'https://discord.com/channels/thread-1' } as any),
    createPrivateEvidenceThread: jest.fn().mockResolvedValue({
      id: 'evidence-1',
      url: 'https://discord.com/channels/evidence-1',
      send: jest.fn().mockResolvedValue({ id: 'evidence-message-1' }),
    } as any),
    createObservedEvidenceThread: jest.fn().mockResolvedValue({
      id: 'observed-evidence-1',
      url: 'https://discord.com/channels/observed-evidence-1',
    } as any),
    createReportIntakeThread: jest.fn().mockResolvedValue({} as any),
    resolveVerificationThread: jest.fn().mockResolvedValue(true),
    reopenVerificationThread: jest.fn().mockResolvedValue(true),
  };
}

export function banLifecycleMocks() {
  return {
    finalizeObservedBan: jest.fn().mockResolvedValue(undefined),
    markCombinedBanCleanupPending: jest.fn(),
    performDiscordMemberBan: jest.fn().mockResolvedValue(undefined),
    performDiscordBanById: jest.fn().mockResolvedValue(undefined),
    finalizeSuccessfulMemberBan: jest.fn().mockResolvedValue(true),
    finalizeSuccessfulCombinedBan: jest.fn().mockResolvedValue(true),
    clearCombinedBanCleanupMarker: jest.fn().mockResolvedValue(true),
  };
}
