import { Message, User } from 'discord.js';

import {
  AdminActionType,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  DetectionType,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildMember,
  buildMessage,
  setupSecurityActions,
  clientWithMember,
} from './securityActionServiceTestHarness';

describe('SecurityActionService (unit)', () => {
  const { getContext, buildService, createPendingCase, buildWithoutGpt, expectOnlyPendingCase } =
    setupSecurityActions();

  it('opens an admin case and applies the case role', async () => {
    const {
      serverRepository,
      userRepository,
      serverMemberRepository,
      detectionEventsRepository,
      userModerationService,
      threadManager,
    } = getContext();

    const guildId = 'guild-admin-open-case';
    const userId = 'user-admin-open-case';
    const moderator = { id: 'admin-open-case' } as User;
    const member = buildMember(guildId, userId);
    const getOrCreateServer = jest.spyOn(serverRepository, 'getOrCreateServer');
    const getOrCreateUser = jest.spyOn(userRepository, 'getOrCreateUser');
    const getOrCreateMember = jest.spyOn(serverMemberRepository, 'getOrCreateMember');

    await buildService().openAdminCase(member, moderator, {
      action: 'open_case',
      reason: 'manual review',
    });

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(1);
    expect(detectionEvents[0].metadata).toMatchObject({
      type: 'admin_case',
      adminId: moderator.id,
      action: 'open_case',
      reason: 'manual review',
    });

    await expectOnlyPendingCase(guildId, userId);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member, moderator);
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
    expect(getOrCreateServer).toHaveBeenCalledTimes(1);
    expect(getOrCreateUser).toHaveBeenCalledTimes(1);
    expect(getOrCreateMember).toHaveBeenCalledTimes(1);
  });

  it('opens a high-risk admin case and applies the case role', async () => {
    const { detectionEventsRepository, userModerationService, threadManager } = getContext();

    const guildId = 'guild-admin-restrict-case';
    const userId = 'user-admin-restrict-case';
    const moderator = { id: 'admin-restrict-case' } as User;
    const member = buildMember(guildId, userId);

    await buildService().openAdminCase(member, moderator, {
      action: 'open_case',
      reason: 'high risk manual review',
    });

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents[0].metadata).toMatchObject({
      type: 'admin_case',
      adminId: moderator.id,
      action: 'open_case',
    });
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member, moderator);
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
  });

  it('applies the case role to an existing active admin case', async () => {
    const { detectionEventsRepository, userModerationService, threadManager, notificationManager } =
      getContext();

    const guildId = 'guild-admin-restrict-existing-case';
    const userId = 'user-admin-restrict-existing-case';
    const moderator = { id: 'admin-restrict-existing-case' } as User;
    const member = buildMember(guildId, userId);
    const existingDetection = await detectionEventsRepository.create({
      server_id: guildId,
      user_id: userId,
      detection_type: DetectionType.GPT_ANALYSIS,
      confidence: 1.0,
      reasons: ['Admin case opened by admin-open-case. No reason provided.'],
      detected_at: new Date(),
    });
    await createPendingCase(guildId, userId, existingDetection.id);

    await buildService().openAdminCase(member, moderator, {
      action: 'open_case',
      reason: 'escalated manual review',
    });

    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member, moderator);
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
    expect(userModerationService.applyCaseRole.mock.invocationCallOrder[0]).toBeLessThan(
      threadManager.createVerificationThread.mock.invocationCallOrder[0]
    );
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);
  });

  it('normalizes blank admin case reasons', async () => {
    const { detectionEventsRepository, notificationManager } = getContext();

    const guildId = 'guild-admin-blank-reason';
    const userId = 'user-admin-blank-reason';
    const moderator = { id: 'admin-blank-reason' } as User;
    const member = buildMember(guildId, userId);

    await buildService().openAdminCase(member, moderator, {
      action: 'open_case',
      reason: '   ',
    });

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents[0].metadata).toMatchObject({
      reason: 'No reason provided.',
    });
    expect(detectionEvents[0].reasons[0]).toBe('Admin case opened by <@admin-blank-reason>.');
    const detectionResult = notificationManager.upsertSuspiciousUserNotification.mock.calls[0][1];
    expect(detectionResult.triggerSource).toBe(DetectionType.ADMIN_CASE);
    expect(detectionResult.triggerContent).toBe('Opened by <@admin-blank-reason>');
  });

  it('preserves trusted admin case metadata over caller metadata', async () => {
    const { detectionEventsRepository } = getContext();

    const guildId = 'guild-admin-metadata-spoof';
    const userId = 'user-admin-metadata-spoof';
    const moderator = { id: 'admin-real' } as User;
    const member = buildMember(guildId, userId);

    await buildService().openAdminCase(member, moderator, {
      action: 'open_case',
      reason: 'real reason',
      metadata: {
        type: 'admin_role_intake',
        adminId: 'admin-spoofed',
        action: 'spoofed_action',
        reason: 'spoofed reason',
      },
    });

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents[0].metadata).toMatchObject({
      type: 'admin_role_intake',
      adminId: 'admin-real',
      action: 'open_case',
      reason: 'real reason',
    });
  });

  it('stores admin case source message metadata on the active case', async () => {
    const { verificationEventRepository, notificationManager } = getContext();

    const guildId = 'guild-admin-message-source';
    const userId = 'user-admin-message-source';
    const moderator = { id: 'admin-message-source' } as User;
    const member = buildMember(guildId, userId);
    const sourceMessage = buildMessage(guildId, 'source-channel-1');

    await buildService().openAdminCase(member, moderator, {
      action: 'open_case',
      reason: 'message evidence',
      metadata: {
        source: 'message_context_case',
        source_channel_id: sourceMessage.channelId,
        source_message_id: sourceMessage.id,
      },
      sourceMessage,
    });

    const activeCase = await verificationEventRepository.findActiveByUserAndServer(userId, guildId);
    expect(activeCase?.metadata).toMatchObject({
      source: 'message_context_case',
      source_channel_id: 'source-channel-1',
      source_message_id: 'message-1',
      source_messages: [
        {
          source: 'message_context_case',
          source_channel_id: 'source-channel-1',
          source_message_id: 'message-1',
        },
      ],
    });
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledWith(
      member,
      expect.any(Object),
      expect.any(Object),
      sourceMessage,
      null
    );
  });

  it('appends additional admin case source messages to an active case', async () => {
    const { verificationEventRepository } = getContext();

    const guildId = 'guild-admin-message-source-append';
    const userId = 'user-admin-message-source-append';
    const moderator = { id: 'admin-message-source' } as User;
    const member = buildMember(guildId, userId);
    const sourceMessageOne = buildMessage(guildId, 'source-channel-1');
    const sourceMessageTwo = {
      ...buildMessage(guildId, 'source-channel-2'),
      id: 'message-2',
      url: `https://discord.com/channels/${guildId}/source-channel-2/message-2`,
    } as Message;
    const service = buildService();

    await service.openAdminCase(member, moderator, {
      action: 'open_case',
      metadata: {
        source: 'message_context_case',
        source_channel_id: sourceMessageOne.channelId,
        source_message_id: sourceMessageOne.id,
      },
      sourceMessage: sourceMessageOne,
    });
    await service.openAdminCase(member, moderator, {
      action: 'open_case',
      metadata: {
        source: 'message_context_case',
        source_channel_id: sourceMessageTwo.channelId,
        source_message_id: sourceMessageTwo.id,
      },
      sourceMessage: sourceMessageTwo,
    });

    const activeCase = await verificationEventRepository.findActiveByUserAndServer(userId, guildId);
    expect(activeCase?.metadata).toMatchObject({
      source_channel_id: 'source-channel-2',
      source_message_id: 'message-2',
      source_messages: [
        {
          source: 'message_context_case',
          source_channel_id: 'source-channel-1',
          source_message_id: 'message-1',
        },
        {
          source: 'message_context_case',
          source_channel_id: 'source-channel-2',
          source_message_id: 'message-2',
        },
      ],
    });
  });

  it('reopens verification and reapplies the case role', async () => {
    const {
      verificationEventRepository,
      notificationManager,
      adminActionService,
      threadManager,
      userModerationService,
    } = getContext();

    const guildId = 'guild-5';
    const userId = 'user-5';
    const moderator = { id: 'admin-2' } as User;
    const member = buildMember(guildId, userId);

    const createdEvent = await verificationEventRepository.createFromDetection(
      null,
      guildId,
      userId,
      VerificationStatus.VERIFIED
    );
    const verificationEvent = (await verificationEventRepository.update(createdEvent.id, {
      attention_state: CaseAttentionState.PARKED,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      containment_status: CaseContainmentStatus.CONTAINED,
      parked_at: new Date(),
      parked_by: 'admin-quarantine',
    }))!;

    const client = clientWithMember(member);

    const service = buildWithoutGpt(client);

    await service.reopenVerification(verificationEvent, moderator);

    const updatedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(updatedEvent?.status).toBe(VerificationStatus.PENDING);
    expect(updatedEvent?.case_revision).toBe(verificationEvent.case_revision + 1);
    expect(updatedEvent?.resolved_at).toBeNull();
    expect(updatedEvent?.resolved_by).toBeNull();
    const reopenedCase = {
      id: verificationEvent.id,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      case_revision: verificationEvent.case_revision + 1,
      case_kind: CaseKind.STANDARD,
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      status: VerificationStatus.PENDING,
    };
    expect(threadManager.reopenVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining(reopenedCase)
    );
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member, moderator);
    expect(notificationManager.logActionToMessage).toHaveBeenCalledWith(
      expect.objectContaining(reopenedCase),
      AdminActionType.REOPEN,
      moderator
    );
    expect(notificationManager.updateNotificationButtons).toHaveBeenCalledWith(
      expect.objectContaining(reopenedCase),
      VerificationStatus.PENDING
    );

    expect(adminActionService.recordAction).toHaveBeenCalledWith({
      server_id: guildId,
      user_id: userId,
      admin_id: moderator.id,
      verification_event_id: verificationEvent.id,
      action_type: AdminActionType.REOPEN,
      previous_status: VerificationStatus.VERIFIED,
      new_status: VerificationStatus.PENDING,
      notes: null,
    });
  });
});
