import { buildVerificationEvent } from '../fakes/verificationEvents';
import { EmbedBuilder, Message } from 'discord.js';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  DetectionType,
  VerificationEvent,
} from '../../repositories/types';
import { VERIFICATION_ACTION_FAILURES_METADATA_KEY } from '../../utils/verificationActionFailures';
import { MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY } from '../../utils/detectionResponseSettings';
import {
  buildMember,
  buildSuspiciousDetection,
  MockMessage,
  buildClientWithBotBanPermission,
  extractLabels,
  extractCustomIds,
  extractUrls,
  setupNotifications,
  mockSentMessage,
} from './notificationManagerTestHarness';

function existingAlert(
  adminChannel: ReturnType<ReturnType<typeof setupNotifications>['getContext']>['adminChannel']
) {
  const member = buildMember('guild-2', 'user-2');
  const detectionResult: DetectionResult = buildSuspiciousDetection({ confidence: 0.8 });
  const existingMessage: MockMessage = {
    id: 'message-2',
    edit: jest.fn().mockResolvedValue(undefined),
  };
  adminChannel.messages.fetch.mockResolvedValue(existingMessage as unknown as Message<true>);
  return { member, detectionResult, existingMessage };
}

describe('NotificationManager (unit)', () => {
  const { getContext, createManager } = setupNotifications();

  function sendNewNotification(
    member: ReturnType<typeof buildMember>,
    detectionResult: DetectionResult,
    botCanBan: boolean
  ) {
    const { adminChannel } = getContext();
    mockSentMessage(adminChannel);
    const manager = botCanBan
      ? createManager(buildClientWithBotBanPermission() as any)
      : createManager();
    const verificationEvent = buildVerificationEvent({ thread_id: null });
    return manager.upsertSuspiciousUserNotification(member, detectionResult, verificationEvent);
  }

  it.each([
    {
      name: 'notifies moderators about member assistance with method-specific copy',
      reason: 'member_assistance',
      expected: 'requested moderator assistance with a Discord image security check',
    },
    {
      name: 'notifies moderators when a completed browser check leaves the case pending',
      reason: 'evidence_only_pass',
      expected: 'A security check was completed. Review the pending case.',
    },
  ] as const)('$name', async ({ reason, expected }) => {
    const { adminChannel } = getContext();

    const manager = createManager();
    await expect(manager.notifyCaptchaAttention(buildVerificationEvent(), reason)).resolves.toBe(
      true
    );
    expect(adminChannel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(expected),
      })
    );
  });

  it('omits an undefined role prefix from CAPTCHA attention notifications', async () => {
    const { adminChannel } = getContext();

    const manager = createManager();

    await expect(manager.notifyCaptchaAttention(buildVerificationEvent(), 'expired')).resolves.toBe(
      true
    );

    expect(adminChannel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.not.stringContaining('undefined'),
      })
    );
  });

  it.each(['notification_config', 'notification_history'] as const)(
    'keeps %s persistence failure separate from Discord delivery',
    async (operation) => {
      const { configService, detectionRepository, adminChannel } = getContext();

      const error = new Error('PRIVATE_PROVIDER_SENTINEL');
      if (operation === 'notification_config') {
        jest.spyOn(configService, 'getServerConfig').mockRejectedValueOnce(error);
      } else {
        jest.spyOn(detectionRepository, 'findByServerAndUser').mockRejectedValueOnce(error);
      }
      const manager = createManager();
      await expect(
        manager.upsertSuspiciousUserNotification(
          buildMember('guild-1', 'user-1'),
          {
            label: 'SUSPICIOUS',
            confidence: 0.9,
            reasons: [],
            triggerSource: DetectionType.SUSPICIOUS_CONTENT,
            triggerContent: '',
          },
          buildVerificationEvent()
        )
      ).rejects.toMatchObject({
        name: 'NotificationPreparationError',
        operation,
        message: 'Case notification data could not be loaded.',
      });
      expect(adminChannel.send).not.toHaveBeenCalled();
    }
  );

  it('sends a new notification when no existing message is set', async () => {
    const { detectionRepository, adminChannel } = getContext();

    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection();

    for (let i = 0; i < 6; i += 1) {
      await detectionRepository.create({
        server_id: 'guild-1',
        user_id: 'user-1',
        detection_type: DetectionType.SUSPICIOUS_CONTENT,
        confidence: 0.5,
        reasons: ['reason'],
        detected_at: new Date(),
      });
    }

    await sendNewNotification(member, detectionResult, true);

    expect(adminChannel.send).toHaveBeenCalledTimes(1);
    const sendArgs = adminChannel.send.mock.calls[0][0] as {
      components: unknown[];
      content?: string;
      allowedMentions?: unknown;
    };
    expect(sendArgs.content).toBeUndefined();
    expect(sendArgs.allowedMentions).toEqual({
      parse: [],
      roles: [],
      users: [],
      repliedUser: false,
    });
    const labels = extractLabels(sendArgs.components);
    expect(labels).toEqual(['Verify', 'Ban...', 'Close', 'Other Actions']);
    expect(extractCustomIds(sendArgs.components)).toEqual([
      'verify_user-1',
      'ban_user-1',
      'close_user-1',
      'admin_actions:m:c:user-1:_:ver-1',
    ]);
  });

  it('preserves parked quarantine presentation when rebuilding a notification', async () => {
    const { adminChannel } = getContext();

    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection();
    adminChannel.send.mockResolvedValue({ id: 'message-1', edit: jest.fn() });
    const manager = createManager();
    const verificationEvent = {
      ...buildVerificationEvent({
        metadata: {
          account_quarantine: {
            result: 'contained',
            removed_role_ids: ['role-1'],
            retained_roles: [],
            failed_removals: [],
            member_bypasses: [],
          },
        },
      }),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
    } as VerificationEvent;

    await manager.upsertSuspiciousUserNotification(member, detectionResult, verificationEvent);

    const sendArgs = adminChannel.send.mock.calls[0][0] as { embeds: EmbedBuilder[] };
    expect(sendArgs.embeds[0].data.title).toBe('Account Quarantine Parked');
    expect(
      sendArgs.embeds[0].data.fields?.find((field) => field.name === 'Account Quarantine')?.value
    ).toContain('Contained and parked');
  });

  it('adds a web case button to suspicious user notifications when configured', async () => {
    const { adminChannel } = getContext();

    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection();
    mockSentMessage(adminChannel);

    const manager = createManager(buildClientWithBotBanPermission() as any);

    await manager.upsertSuspiciousUserNotification(
      member,
      detectionResult,
      buildVerificationEvent({ id: 'ver-1', thread_id: null })
    );

    const sendArgs = adminChannel.send.mock.calls[0][0] as { components: unknown[] };
    expect(extractLabels(sendArgs.components)).toEqual([
      'Verify',
      'Ban...',
      'Close',
      'Other Actions',
      'Web Case',
    ]);
    expect(extractUrls(sendArgs.components)).toEqual([
      'https://drasilbot.com/admin/guild/guild-1/cases/ver-1',
    ]);
  });

  it('hides the ban action when explicitly disabled', async () => {
    const { configService, adminChannel } = getContext();

    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      admin_notification_role_id: null,
      settings: { [MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY]: false },
    } as any);
    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection();
    mockSentMessage(adminChannel);

    const manager = createManager(buildClientWithBotBanPermission() as any);

    await manager.upsertSuspiciousUserNotification(
      member,
      detectionResult,
      buildVerificationEvent({ thread_id: null })
    );

    const sendArgs = adminChannel.send.mock.calls[0][0] as { components: unknown[] };
    expect(extractLabels(sendArgs.components)).not.toContain('Ban...');
  });

  it('renders moderation action warnings on suspicious user notifications', async () => {
    const { adminChannel } = getContext();

    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection();

    mockSentMessage(adminChannel);

    const manager = createManager(buildClientWithBotBanPermission() as any);
    const verificationEvent = buildVerificationEvent({
      metadata: {
        [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: [
          {
            action: 'case_role',
            message: 'Missing Permissions',
            at: '2026-05-25T00:00:00.000Z',
          },
        ],
      },
    });

    await manager.upsertSuspiciousUserNotification(member, detectionResult, verificationEvent);

    const sendArgs = adminChannel.send.mock.calls[0][0] as { embeds: EmbedBuilder[] };
    const warningField = sendArgs.embeds[0].data.fields?.find(
      (field) => field.name === 'Moderation Action Warning'
    );

    expect(warningField?.value).toContain('Case role assignment failed');
    expect(warningField?.value).toContain(
      'If unresolved, check bot permissions and role hierarchy'
    );
    expect(warningField?.value).toContain('Case saved.');
  });

  it('pings the admin notification role when configured and sending new notification', async () => {
    const { configService, adminChannel } = getContext();

    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      admin_notification_role_id: 'role-1',
      settings: {},
    } as any);

    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection();

    await sendNewNotification(member, detectionResult, true);

    expect(adminChannel.send).toHaveBeenCalledTimes(1);
    const sendArgs = adminChannel.send.mock.calls[0][0] as {
      content?: string;
      allowedMentions?: {
        parse?: string[];
        roles?: string[];
        users?: string[];
        repliedUser?: boolean;
      };
    };
    expect(sendArgs.content).toBe('<@&role-1>');
    expect(sendArgs.allowedMentions).toEqual({
      parse: [],
      roles: ['role-1'],
      users: [],
      repliedUser: false,
    });
  });

  it('pings configured case responder roles with constrained allowed mentions', async () => {
    const { configService, adminChannel } = getContext();

    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      admin_notification_role_id: 'role-1',
      settings: {
        case_responder_role_ids: ['123456789012345678', '234567890123456789'],
        case_responder_routing_mode: 'ping_only',
      },
    } as any);

    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection();

    await sendNewNotification(member, detectionResult, false);

    const sendArgs = adminChannel.send.mock.calls[0][0] as {
      content?: string;
      allowedMentions?: { roles?: string[] };
    };
    expect(sendArgs.content).toBe('<@&role-1> <@&123456789012345678> <@&234567890123456789>');
    expect(sendArgs.allowedMentions?.roles).toEqual([
      'role-1',
      '123456789012345678',
      '234567890123456789',
    ]);
  });

  it('does not include a mention payload when editing an existing notification (even if role is configured)', async () => {
    const { configService, adminChannel } = getContext();

    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      admin_notification_role_id: 'role-1',
      settings: {},
    } as any);

    const { member, detectionResult, existingMessage } = existingAlert(adminChannel);

    const manager = createManager(buildClientWithBotBanPermission() as any);
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-2',
      thread_id: 'thread-1',
    });

    await manager.upsertSuspiciousUserNotification(member, detectionResult, verificationEvent);

    expect(existingMessage.edit).toHaveBeenCalledTimes(1);
    const editArgs = existingMessage.edit.mock.calls[0][0] as {
      content?: string;
      allowedMentions?: unknown;
    };

    expect(editArgs.content).toBeUndefined();
    expect(editArgs.allowedMentions).toEqual({ parse: [] });
  });

  it('edits existing notification and omits Create Thread when thread exists', async () => {
    const { adminChannel } = getContext();

    const { member, detectionResult, existingMessage } = existingAlert(adminChannel);

    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-2',
      thread_id: 'thread-1',
    });

    await manager.upsertSuspiciousUserNotification(member, detectionResult, verificationEvent);

    expect(existingMessage.edit).toHaveBeenCalledTimes(1);
    const editArgs = existingMessage.edit.mock.calls[0][0] as {
      components: unknown[];
      content?: string;
      allowedMentions?: unknown;
    };
    expect(editArgs.content).toBeUndefined();
    expect(editArgs.allowedMentions).toEqual({ parse: [] });
    const labels = extractLabels(editArgs.components);
    expect(labels).toEqual(['Verify', 'Ban...', 'Close', 'Other Actions']);
  });
});
