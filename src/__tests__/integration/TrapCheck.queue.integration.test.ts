import type { User } from 'discord.js';
import { KickExecutionError } from '../../services/UserModerationService';
import { VerificationStatus } from '../../repositories/types';
import { getCaseReviewReminderSettings } from '../../utils/caseReviewReminderSettings';
import { caseRoleDescription } from '../../utils/caseReviewPresentation';
import { pendingCaseReviews } from '../../utils/caseReviewQueue';
import { caseRoleId, serverId, publish, roleId, userId, joinedAt } from './trapCheckTestHarness';
import { setupTrapQueue } from './trapQueueTestHarness';

const integration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

integration('Trap check admission and release', () => {
  const { issueTrapChallenge, passTrapChallenge, signal } = setupTrapQueue();

  it.each(['delivery', 'delivery race'] as const)(
    'runs a real trap case through the bound queue with %s',
    async (scenario) => {
      const { prisma, challenge, threads, event, held } = await issueTrapChallenge(scenario);
      expect(challenge.delivered_at).toBeNull();
      expect(challenge.delivery_error_code).toBeTruthy();
      expect(
        await prisma.moderation_action_requests.count({
          where: { action_type: 'notify_captcha_attention' },
        })
      ).toBe(1);
      if (scenario === 'delivery race')
        expect(threads.retractCaptchaChallenge).toHaveBeenCalledWith(
          expect.objectContaining({ id: event.id }),
          'delivery-1'
        );
      expect(held.has(caseRoleId)).toBe(true);
    }
  );

  it.each([
    'interrupted release',
    'interrupted release then changed rule',
    'interrupted release then rejoin',
  ] as const)('runs a real trap case through the bound queue with %s', async (scenario) => {
    const {
      roleManager,
      held,
      run,
      cases,
      event,
      challenge,
      prisma,
      member,
      notifications,
      moderation,
    } = await passTrapChallenge(scenario);
    // The old worker has removed both roles and never reaches the database commit.
    let removed!: () => void;
    const interrupted = new Promise<void>((resolve) => {
      removed = resolve;
    });
    roleManager.removeCaseRole.mockImplementationOnce(async () => {
      held.delete(caseRoleId);
      removed();
      return new Promise<boolean>(() => {});
    });
    await Promise.race([
      interrupted,
      run().then(() => {
        throw new Error('Did not reach removal');
      }),
    ]);
    const before = await cases.findById(event.id);
    expect(before?.metadata).toMatchObject({
      trap_release: {
        challenge_id: challenge.id,
        generation: 1,
        case_revision: event.case_revision,
        joined_at: joinedAt.toISOString(),
        case_role_id: caseRoleId,
        attempt_id: expect.any(String),
      },
    });
    expect(caseRoleDescription(before!)).toMatch(/unconfirmed/i);
    if (scenario.endsWith('changed rule')) {
      await prisma.moderation_protocols.update({
        where: { server_id: serverId },
        data: { revision: 2, state: publish('manual', publish('restore')) },
      });
    }
    if (scenario.endsWith('rejoin')) Object.assign(member, { joinedAt: new Date() });
    await cases.patchMetadata(event.id, { separate_evidence: 'untouched' });
    expect(await run()).toMatchObject({ outcome: { effect: 'held', resolved: false } });
    const pending = await cases.findById(event.id, { includeReviewCheck: true });
    expect(pending?.metadata).toMatchObject({
      separate_evidence: 'untouched',
      trap_check_hold: {
        reason: 'trap_compensation_failed',
        generation: 1,
        challenge_id: challenge.id,
      },
    });
    expect(notifications.notifyCaptchaAttention).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: event.id }),
      'trap_compensation_failed'
    );
    expect(
      pendingCaseReviews(serverId, [pending!], getCaseReviewReminderSettings(), Date.now())
        .actionable[0].reason
    ).toBe('restriction_unconfirmed');
    expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
    expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(1);
    expect(member.roles.add).not.toHaveBeenCalled();
    if (scenario === 'interrupted release') {
      await moderation.applyCaseRole(member);
      const repaired = await cases.findById(event.id, { includeReviewCheck: true });
      expect(caseRoleDescription(repaired!)).toMatch(/applied/);
      expect(repaired?.metadata).toMatchObject({
        trap_check_hold: { reason: 'trap_compensation_failed' },
        separate_evidence: 'untouched',
      });
      await run();
      expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
      expect(caseRoleDescription((await cases.findById(event.id))!)).toMatch(/applied/);
    }
  });

  it('runs a real trap case through the bound queue with newer restriction', async () => {
    const {
      run,
      interruptThreadClosure,
      expectOriginalReceipts,
      held,
      roles,
      prisma,
      notifications,
      event,
      roleManager,
    } = await passTrapChallenge('newer restriction');
    await interruptThreadClosure();
    // A different restriction can be active before there is another pending case row.
    const laterRole = '910000000000000098';
    held.set(laterRole, { ...roles.get(caseRoleId)!, id: laterRole });
    await prisma.servers.update({
      where: { guild_id: serverId },
      data: { case_role_id: laterRole },
    });
    await prisma.server_members.updateMany({
      data: {
        case_role_active: true,
        verification_status: 'pending',
        updated_by: 'later-staff',
      },
    });
    const before = await prisma.server_members.findFirstOrThrow();
    expect(await run()).toMatchObject({
      kind: 'outcome',
      outcome: {
        effect: 'held',
        resolved: false,
        case_finalized: true,
        held_reason: 'trap_role_review',
      },
    });
    expect(notifications.notifyCaptchaAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: event.id }),
      'trap_restriction_review'
    );
    await expectOriginalReceipts();
    expect(await prisma.server_members.findFirstOrThrow()).toEqual(before);
    expect(held.has(laterRole)).toBe(true);
    expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
    expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(1);
  });

  it.each(['newer snapshot', 'newer pending snapshot', 'newer case role'] as const)(
    'runs a real trap case through the bound queue with %s',
    async (scenario) => {
      const {
        interruptThreadClosure,
        run,
        expectOriginalReceipts,
        cases,
        prisma,
        held,
        roles,
        notifications,
        event,
        roleManager,
        member,
      } = await passTrapChallenge(scenario);
      await interruptThreadClosure();
      const pending = scenario !== 'newer snapshot';
      // A later case may already own a fresh active snapshot before this receipt is retried.
      const newer = await cases.createFromDetection(
        null,
        serverId,
        userId,
        pending ? VerificationStatus.PENDING : VerificationStatus.VERIFIED
      );
      await prisma.$executeRaw`UPDATE server_members SET last_verified_at=clock_timestamp(),updated_by='later-staff'
        WHERE server_id=${serverId} AND user_id=${userId}`;
      if (scenario === 'newer case role') {
        held.set(caseRoleId, roles.get(caseRoleId)!);
        await prisma.server_members.updateMany({
          data: { case_role_active: true, verification_status: 'pending' },
        });
      }
      const audit = await prisma.server_members.findFirstOrThrow();
      const before = await prisma.role_quarantine_snapshots.create({
        data: {
          server_id: serverId,
          user_id: userId,
          verification_event_id: newer.id,
          mode: 'on',
          original_role_ids: [roleId],
          planned_role_ids: [roleId],
          removed_role_ids: [roleId],
          metadata: { owner: 'newer' },
        },
      });
      if (scenario === 'newer case role') {
        jest.mocked(notifications.notifyCaptchaAttention!).mockResolvedValueOnce(false);
        await expect(run()).rejects.toThrow('Failed to notify moderators');
        await expectOriginalReceipts();
      }
      expect(await run()).toMatchObject({
        kind: 'outcome',
        outcome: pending
          ? {
              effect: 'held',
              resolved: false,
              case_finalized: true,
              held_reason: 'other_pending_case',
            }
          : { effect: 'resolved', resolved: true },
      });
      if (pending)
        expect(notifications.notifyCaptchaAttention).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: event.id }),
          'trap_restriction_review'
        );
      await expectOriginalReceipts();
      expect(await cases.findById(newer.id)).toEqual(newer);
      expect(held.has(caseRoleId)).toBe(scenario === 'newer case role');
      expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(1);
      expect(
        await prisma.role_quarantine_snapshots.findUnique({ where: { id: before.id } })
      ).toEqual(before);
      expect(await prisma.server_members.findFirstOrThrow()).toEqual(audit);
      expect(member.roles.add).not.toHaveBeenCalled();
      expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
    }
  );

  it('runs a real trap case through the bound queue with competing action', async () => {
    const { run, cases, event, held, roleManager, notifications } =
      await passTrapChallenge('competing action');
    const outcome = await run();
    expect(outcome).toMatchObject({ kind: 'outcome', outcome: { resolved: false } });
    expect((await cases.findById(event.id))?.quarantine_attempt_id).toBe(
      'case-terminal-action:other'
    );
    expect(held.has(caseRoleId)).toBe(false);
    expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(1);
    expect(notifications.notifyCaptchaAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: event.id }),
      'trap_compensation_failed'
    );
  });

  it.each([
    ['staff', 'evidence_only_pass', false],
    ['permission', 'trap_role_review', false],
    ['handoff retry', 'trap_role_review', false],
    ['report', 'trap_check_held', false],
    ['unknown kick', 'trap_check_held', false],
    ['commit race', 'trap_check_held', true],
    ['linked report', 'trap_check_held', true],
  ] as const)(
    'runs a real trap case through the bound queue with %s',
    async (scenario, reason, duringRemoval) => {
      const {
        permission,
        moderation,
        actions,
        member,
        detections,
        prisma,
        notifications,
        run,
        event,
        roleManager,
        held,
        cases,
        challenge,
      } = await passTrapChallenge(scenario);
      if (scenario === 'permission') permission.mockReturnValue(false);
      if (scenario === 'report') await signal('user_report');
      if (scenario === 'unknown kick') {
        const alert = await signal('suspicious_content');
        const unknown = new KickExecutionError('unknown', 'kick', new Error('No reply'));
        jest.spyOn(moderation, 'kickUser').mockRejectedValueOnce(unknown);
        await expect(
          actions.kickObservedDetection(member, alert.id, { id: 'moderator' } as User, 'Observed')
        ).rejects.toBe(unknown);
        expect((await detections.findById(alert.id))?.metadata).toMatchObject({
          observed_action: 'kick',
          observed_action_by: 'moderator',
        });
        expect(
          await prisma.admin_actions.count({
            where: { detection_event_id: alert.id, action_type: 'kick' },
          })
        ).toBe(0);
      }
      if (scenario === 'handoff retry') {
        permission.mockReturnValue(false);
        jest.mocked(notifications.notifyCaptchaAttention!).mockResolvedValueOnce(false);
        await expect(run()).rejects.toThrow('Failed to notify moderators');
        permission.mockReturnValue(true);
      }
      const outcome = await run();
      expect(outcome).toMatchObject({ kind: 'outcome', outcome: { resolved: false } });
      expect(notifications.notifyCaptchaAttention).toHaveBeenCalledWith(
        expect.objectContaining({ id: event.id }),
        reason
      );
      expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(duringRemoval ? 1 : 0);
      expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(duringRemoval ? 2 : 1);
      expect(held.has(caseRoleId)).toBe(true);
      const pending = await cases.findById(event.id);
      expect(pending?.status).toBe('pending');
      if (scenario === 'linked report') {
        expect(pending).toMatchObject({
          case_revision: event.case_revision + 1,
          detection_event_id: event.detection_event_id,
          metadata: { review_activity: { kind: 'evidence' } },
        });
        expect(
          await prisma.detection_events.count({
            where: { detection_type: 'user_report', latest_verification_event_id: event.id },
          })
        ).toBe(1);
      }
      if (scenario !== 'staff')
        expect(pending?.metadata).toMatchObject({
          trap_check_hold: { reason, generation: 1, challenge_id: challenge.id },
        });
    }
  );

  it.each(['restore', 'quarantine', 'recovery'] as const)(
    'runs a real trap case through the bound queue with %s',
    async (scenario) => {
      const {
        interruptThreadClosure,
        run,
        cases,
        event,
        members,
        roleManager,
        held,
        member,
        prisma,
        snapshots,
      } = await passTrapChallenge(scenario);
      if (scenario === 'recovery') await interruptThreadClosure();
      const outcome = await run();
      expect(outcome).toMatchObject({
        kind: 'outcome',
        outcome: { effect: 'resolved', resolved: true },
      });
      expect((await cases.findById(event.id))?.status).toBe('verified');
      expect((await members.findByServerAndUser(serverId, userId))?.case_role_active).toBe(false);
      expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
      expect(held.has(roleId)).toBe(false);
      expect(member.roles.add).not.toHaveBeenCalled();
      if (scenario === 'quarantine') {
        const snapshot = await prisma.role_quarantine_snapshots.findFirstOrThrow();
        expect(snapshot).toMatchObject({
          status: 'restored',
          removed_role_ids: [roleId],
          restored_role_ids: [],
        });
        expect(await snapshots.findActiveCompletedForRestoration()).toEqual([]);
      }
    }
  );
});
