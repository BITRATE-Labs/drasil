import { User, type GuildMember } from 'discord.js';
import {
  AdminActionType,
  ModerationOutcomeSource,
  ModerationOutcomeType,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildMember,
  buildGuildWithMember,
  buildGuildWithoutMember,
  setupUserModeration,
} from './userModerationServiceTestHarness';

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createDetection,
    registerSubject,
    abandonedQuarantine,
    createParkedCase,
    registerRestrictedSubject,
    createDetectedCase,
    createIncompleteCase,
    expectSingleOutcome,
  } = setupUserModeration();

  async function expectQuarantineBlocksClosure(
    guildId: string,
    userId: string,
    member: GuildMember
  ) {
    const { roleManager } = getContext();
    const service = buildService();
    await expect(
      service.closeCaseNoAction(buildGuildWithMember(guildId, member), userId, {
        id: 'moderator-close',
      } as User)
    ).rejects.toThrow(
      'An account quarantine can only be released with Verify User, Kick User, or Ban User.'
    );
    expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
  }

  it('closes a pending case with no action and removes existing restriction', async () => {
    const {
      serverMemberRepository,
      verificationEventRepository,
      adminActionRepository,
      roleManager,
      threadManager,
      notificationManager,
    } = getContext();

    const guildId = 'guild-close';
    const userId = 'user-close';
    const moderator = { id: 'mod-close' } as User;
    const member = buildMember(guildId, userId);
    const guild = buildGuildWithMember(guildId, member);

    await registerRestrictedSubject(guildId, userId);

    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);
    await verificationEventRepository.update(verificationEvent.id, {
      notification_message_id: 'admin-message-1',
    });
    const updateVerificationEvent = jest.spyOn(verificationEventRepository, 'update');
    const upsertServerMember = jest.spyOn(serverMemberRepository, 'upsertMember');

    const service = buildService();

    const closedCount = await service.closeCaseNoAction(
      guild,
      userId,
      moderator,
      'No further action needed.'
    );

    expect(closedCount).toBe(1);
    const updatedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(updatedEvent?.status).toBe(VerificationStatus.CLOSED_NO_ACTION);
    expect(updatedEvent?.resolved_by).toBe(moderator.id);
    expect(updatedEvent?.resolved_at).not.toBeNull();
    expect(updatedEvent?.notes).toBe('No further action needed.');

    const serverMember = await serverMemberRepository.findByServerAndUser(guildId, userId);
    expect(serverMember?.verification_status).toBe(VerificationStatus.CLOSED_NO_ACTION);
    expect(serverMember?.case_role_active).toBe(false);

    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(1);
    expect(adminActions[0]).toEqual(
      expect.objectContaining({
        action_type: AdminActionType.CLOSE_NO_ACTION,
        previous_status: VerificationStatus.PENDING,
        new_status: VerificationStatus.CLOSED_NO_ACTION,
      })
    );

    await expectSingleOutcome(guildId, userId, {
      outcome_type: ModerationOutcomeType.CLOSED_NO_ACTION,
      source: ModerationOutcomeSource.DRASIL,
      actor_id: moderator.id,
      verification_event_id: verificationEvent.id,
      detection_event_id: detectionEvent.id,
    });

    expect(roleManager.removeCaseRole).toHaveBeenCalledWith(member);
    expect(updateVerificationEvent.mock.invocationCallOrder[0]).toBeLessThan(
      roleManager.removeCaseRole.mock.invocationCallOrder[0]
    );
    expect(roleManager.removeCaseRole.mock.invocationCallOrder[0]).toBeLessThan(
      upsertServerMember.mock.invocationCallOrder[0]
    );
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      VerificationStatus.CLOSED_NO_ACTION,
      moderator.id
    );
    expect(notificationManager.logActionToMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      AdminActionType.CLOSE_NO_ACTION,
      moderator
    );
    expect(notificationManager.updateNotificationButtons).toHaveBeenCalled();
  });

  it('rejects close-no-action when the current case is a parked account quarantine', async () => {
    const guildId = 'guild-close-parked';
    const userId = 'user-close-parked';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    await createParkedCase(guildId, userId);
    await expectQuarantineBlocksClosure(guildId, userId, member);
  });

  it('rejects close-no-action when compromised-account containment is incomplete', async () => {
    const guildId = 'guild-close-incomplete';
    const userId = 'user-close-incomplete';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    await createIncompleteCase(guildId, userId, {
      quarantine_case_role_id: 'persisted-quarantine-role',
    });
    await expectQuarantineBlocksClosure(guildId, userId, member);
  });

  it('retries no-action case role cleanup after case events are already closed', async () => {
    const {
      serverMemberRepository,
      verificationEventRepository,
      roleManager,
      threadManager,
      notificationManager,
    } = getContext();

    const guildId = 'guild-close-retry';
    const userId = 'user-close-retry';
    const moderator = { id: 'mod-close-retry' } as User;
    const member = buildMember(guildId, userId);
    const guild = buildGuildWithMember(guildId, member);

    await registerRestrictedSubject(guildId, userId);

    const detectionEvent = await createDetection(guildId, userId);
    const verificationEvent = await verificationEventRepository.createFromDetection(
      detectionEvent.id,
      guildId,
      userId,
      VerificationStatus.CLOSED_NO_ACTION
    );

    const service = buildService();

    const closedCount = await service.closeCaseNoAction(guild, userId, moderator);

    expect(closedCount).toBe(0);
    expect(roleManager.removeCaseRole).toHaveBeenCalledWith(member);
    expect(await verificationEventRepository.findById(verificationEvent.id)).toEqual(
      expect.objectContaining({ status: VerificationStatus.CLOSED_NO_ACTION })
    );
    expect(await serverMemberRepository.findByServerAndUser(guildId, userId)).toEqual(
      expect.objectContaining({
        case_role_active: false,
        verification_status: VerificationStatus.CLOSED_NO_ACTION,
        last_status_change: expect.any(Date),
      })
    );
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
    expect(notificationManager.logActionToMessage).not.toHaveBeenCalled();
  });

  it('abandons role quarantine when closing no-action for an absent member', async () => {
    const { roleManager, verificationEventRepository } = getContext();

    const guildId = 'guild-close-absent';
    const userId = 'user-close-absent';
    const moderator = { id: 'mod-close-absent' } as User;
    const guild = buildGuildWithoutMember(guildId);
    const roleQuarantineService = abandonedQuarantine();

    await registerRestrictedSubject(guildId, userId);
    const { verificationEvent } = await createDetectedCase(guildId, userId);

    const service = buildService({ roleQuarantineService });

    const closedCount = await service.closeCaseNoAction(guild, userId, moderator);

    expect(closedCount).toBe(1);
    expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
    expect(roleQuarantineService.restoreMemberRoles).not.toHaveBeenCalled();
    expect(roleQuarantineService.abandonActiveSnapshot).toHaveBeenCalledWith(
      guildId,
      userId,
      'close_no_action_member_absent',
      moderator.id
    );
    expect(await verificationEventRepository.findById(verificationEvent.id)).toEqual(
      expect.objectContaining({ status: VerificationStatus.CLOSED_NO_ACTION })
    );
  });

  it('abandons role quarantine when retrying no-action cleanup for an absent member', async () => {
    const { serverMemberRepository, verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-close-absent-retry';
    const userId = 'user-close-absent-retry';
    const moderator = { id: 'mod-close-absent-retry' } as User;
    const guild = buildGuildWithoutMember(guildId);
    const roleQuarantineService = abandonedQuarantine();

    await registerSubject(guildId, userId);
    await serverMemberRepository.upsertMember(guildId, userId, {
      case_role_active: true,
      verification_status: VerificationStatus.CLOSED_NO_ACTION,
    });
    const detectionEvent = await createDetection(guildId, userId);
    await verificationEventRepository.createFromDetection(
      detectionEvent.id,
      guildId,
      userId,
      VerificationStatus.CLOSED_NO_ACTION
    );

    const service = buildService({ roleQuarantineService });

    const closedCount = await service.closeCaseNoAction(guild, userId, moderator);

    expect(closedCount).toBe(0);
    expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
    expect(roleQuarantineService.restoreMemberRoles).not.toHaveBeenCalled();
    expect(roleQuarantineService.abandonActiveSnapshot).toHaveBeenCalledWith(
      guildId,
      userId,
      'close_no_action_member_absent',
      moderator.id
    );
  });
});
