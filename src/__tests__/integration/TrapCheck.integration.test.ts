import { trapReleaseMarker } from '../../repositories/trapCheck';
import { DetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { RoleQuarantineSnapshotRepository } from '../../repositories/RoleQuarantineSnapshotRepository';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
} from '../../repositories/types';
import { getCaseReviewReminderSettings } from '../../utils/caseReviewReminderSettings';
import { pendingCaseReviews } from '../../utils/caseReviewQueue';
import {
  serverId,
  joinedAt,
  userId,
  roleId,
  publish,
  setupTrapChecks,
} from './trapCheckTestHarness';

const integration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

integration('Trap check admission and release', () => {
  const { getContext, open, issue, pass, changeSettings, signal } = setupTrapChecks();

  it('shows the current delivery state in both staff reads without erasing a failed generation', async () => {
    const { challenges, cases } = getContext();

    const { subject, challenge, trap } = await issue();
    const id = subject.verificationEventId;
    const failure = { effect: 'delivery_failed', challenge_id: challenge.id, generation: 1 };
    expect(await challenges.recordDeliveryFailure(challenge.id, 1, 'discord_delivery_failed')).toBe(
      true
    );
    await cases.patchMetadata(id, { trap_check: failure });

    async function queue() {
      const events = await cases.findReviewablePendingByServer(serverId);
      const selected = await cases.findById(id, { includeReviewCheck: true });
      expect(JSON.stringify(events[0])).toBe(JSON.stringify(selected));
      expect(selected?.metadata).toMatchObject({ trap_check: failure });
      expect(selected?.captcha_challenges).not.toHaveProperty('link_token_hash');
      return pendingCaseReviews(serverId, events, getCaseReviewReminderSettings(), Date.now());
    }
    expect((await queue()).actionable[0].reason).toBe('check_delivery');

    const retry = await challenges.retry({
      ...subject,
      provider: trap.method,
      methodRevision: trap.methodRevision,
      requestSource: CaptchaChallengeRequestSource.MODERATOR,
      passEffect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      requestedBy: '910000000000000008',
      tokenHash: 'moderator-retry',
      expiresAt: new Date(Date.now() + 3600000),
      expectedChallengeId: challenge.id,
      expectedGeneration: 1,
    });
    expect(await challenges.recordDelivery(retry.id, retry.generation)).toBe(true);
    expect((await queue()).waiting).toHaveLength(1);
  });

  it.each([
    ['dismissed', { observed_action: 'dismiss' }, 'send_check'],
    [
      'resolved',
      {
        automatic_moderation_response: {
          action: 'notify',
          outcome: 'notified',
          updatedAt: joinedAt.toISOString(),
          failures: [],
          caseId: null,
          attention: 'resolved',
        },
      },
      'send_check',
    ],
    ['malformed', { automatic_moderation_response: { attention: 'resolved' } }, 'staff'],
    ['unknown', { observed_action: 'untrusted' }, 'staff'],
    ['open', { observed_action: 'open_case' }, 'staff'],
  ] as const)(
    'checks the status of an earlier %s alert before sending',
    async (_, metadata, outcome) => {
      const { prisma, challenges } = getContext();

      const { subject } = await open();
      await prisma.detection_events.create({
        data: {
          server_id: serverId,
          user_id: userId,
          detection_type: 'suspicious_content',
          confidence: 1,
          reasons: [],
          metadata,
        },
      });
      expect(await challenges.reviewTrapCheck({ ...subject, phase: 'issue' })).toMatchObject({
        outcome,
      });
    }
  );

  it('keeps a claimed kick open until a matching moderator action confirms it', async () => {
    const { prisma, challenges } = getContext();

    const { subject, detection } = await open();
    const alert = await signal('suspicious_content');
    const events = new DetectionEventsRepository(prisma);
    const claim = await events.claimObservedAction(alert.id, {
      observed_action: 'kick',
      observed_action_by: 'moderator',
      observed_action_at: joinedAt.toISOString(),
    });
    expect(claim).not.toBeNull();
    const review = () => challenges.reviewTrapCheck({ ...subject, phase: 'issue' });
    expect(await review()).toMatchObject({ outcome: 'staff' });
    const receipt = {
      server_id: serverId,
      user_id: userId,
      detection_event_id: alert.id,
      admin_id: 'moderator',
      action_type: 'kick',
    } as const;
    await prisma.admin_actions.createMany({
      data: [
        { ...receipt, detection_event_id: detection.id },
        { ...receipt, admin_id: 'another-moderator' },
        { ...receipt, action_at: new Date(joinedAt.getTime() - 1000) },
        { ...receipt, action_type: 'verify' },
      ],
    });
    expect(await review()).toMatchObject({ outcome: 'staff' });
    await prisma.admin_actions.create({ data: receipt });
    expect(await review()).toMatchObject({ outcome: 'send_check' });
  });

  it('fences another release, a stale generation and a delayed worker holding weaker evidence', async () => {
    const { cases, challenges } = getContext();

    const { subject, challenge, trap, target, completion } = await pass();
    const id = subject.verificationEventId;
    const marker = trapReleaseMarker(trap, challenge.id, 1, completion.releaseAttemptId);
    const guarded = {
      expectedCaseRevision: subject.caseRevision,
      expectedTrapPass: challenge,
      expectedTrapHold: null,
      expectedTrapRelease: marker,
    };
    expect(
      await cases.patchMetadata(
        id,
        { trap_release: marker },
        { ...guarded, expectedTrapRelease: null }
      )
    ).toBeNull();
    expect(
      await challenges.reviewTrapCheck({ ...target, phase: 'pass', releaseAttemptId: 'another' })
    ).toMatchObject({ outcome: 'staff' });
    const urgent = {
      challenge_id: challenge.id,
      generation: 1,
      effect: 'held',
      reason: 'trap_compensation_failed',
    };
    expect(
      await cases.patchMetadata(
        id,
        { trap_check_hold: urgent },
        { ...guarded, expectedTrapPass: { id: challenge.id, generation: 2 } }
      )
    ).toBeNull();
    expect(await cases.patchMetadata(id, { trap_check_hold: urgent }, guarded)).not.toBeNull();
    expect(
      await cases.patchMetadata(
        id,
        { trap_check_hold: { ...urgent, reason: 'trap_check_held' } },
        guarded
      )
    ).toBeNull();
    expect((await cases.findById(id))?.metadata).toMatchObject({ trap_check_hold: urgent });
    expect(await cases.completeCaptchaVerification(completion)).toBeNull();
  });

  it('retires a passed check and its hold on reopen, preserving original evidence', async () => {
    const { cases, prisma, challenges } = getContext();

    const { subject, challenge } = await pass();
    const id = subject.verificationEventId;
    const hold = {
      challenge_id: challenge.id,
      generation: 1,
      effect: 'held',
      reason: 'trap_compensation_failed',
    };
    await cases.patchMetadata(id, {
      unrelated: 123,
      trap_check_hold: hold,
      trap_check: { challenge_id: challenge.id, generation: 1, effect: 'delivered' },
    });
    await prisma.verification_events.update({
      where: { id },
      data: { status: 'verified', resolved_at: new Date() },
    });
    await cases.reopen(id);
    const reopened = await cases.findById(id, { includeReviewCheck: true });
    expect(
      await cases.patchMetadata(
        id,
        { trap_check_hold: hold },
        {
          expectedCaseRevision: reopened!.case_revision,
          expectedTrapPass: challenge,
          expectedTrapHold: null,
        }
      )
    ).toBeNull();
    expect(reopened?.metadata).not.toHaveProperty('trap_check_hold');
    expect(reopened?.metadata).not.toHaveProperty('trap_check');
    expect(reopened?.metadata).toMatchObject({
      unrelated: 123,
      trap_review_history: [{ trap_check_hold: hold }],
    });
    expect((await challenges.findById(challenge.id))?.status).toBe('passed');
    expect(
      pendingCaseReviews(serverId, [reopened!], getCaseReviewReminderSettings(), Date.now())
        .actionable
    ).toEqual([]);
  });

  it('merges a staff receipt only into its original pending hold', async () => {
    const { cases, prisma } = getContext();

    const {
      subject: { verificationEventId: id },
    } = await open();
    const hold = { decision: 'staff', effect: 'held', staff_notice: 'unconfirmed' };
    const patch = { trap_check_hold: hold };
    expect(await cases.patchMetadata(id, patch, { expectedTrapHold: null })).not.toBeNull();
    expect(await cases.patchMetadata(id, patch, { expectedTrapHold: null })).toBeNull();
    await cases.patchMetadata(id, { review_owner_id: 'owner' });
    const receipt = { ...hold, staff_notice: 'failed' };
    const recorded = await cases.patchMetadata(
      id,
      { trap_check_hold: receipt },
      { expectedTrapHold: hold }
    );
    expect(recorded?.metadata).toMatchObject({
      trap_check_hold: receipt,
      review_owner_id: 'owner',
    });
    const later = { effect: 'held', reason: 'trap_compensation_failed' };
    await cases.patchMetadata(id, { trap_check_hold: later });
    expect(await cases.patchMetadata(id, patch, { expectedTrapHold: receipt })).toBeNull();
    await prisma.verification_events.update({ where: { id }, data: { resolved_at: new Date() } });
    expect(await cases.patchMetadata(id, patch, { expectedTrapHold: later })).toBeNull();
    expect((await cases.findById(id))?.metadata).toMatchObject({ trap_check_hold: later });
  });

  it('records an unchanged delivered trap-only decision and commits once', async () => {
    const { prisma, challenges, cases } = getContext();

    const { target, completion, challenge } = await pass();
    expect(challenge.pass_effect).toBe(CaptchaChallengePassEffect.VERIFY_TRAP_ONLY);
    expect(
      await prisma.$queryRaw`SELECT c.requested_at<=c.delivered_at AS issued_before_delivery,
      c.delivered_at<=a.created_at AS delivered_before_attempt, a.validated_at=c.passed_at AS bound
      FROM captcha_challenges c JOIN captcha_challenge_attempts a ON c.id=a.captcha_challenge_id`
    ).toEqual([{ issued_before_delivery: true, delivered_before_attempt: true, bound: true }]);
    expect(await challenges.reviewTrapCheck({ ...target, phase: 'pass' })).toMatchObject({
      outcome: 'restore',
    });
    expect(
      await cases.completeCaptchaVerification({ ...completion, releaseAttemptId: 'later-attempt' })
    ).toBeNull();
    expect(
      await cases.completeCaptchaVerification({ ...completion, releaseAttemptId: undefined })
    ).toBeNull();
    const { trap, ...withoutBinding } = completion;
    expect(await cases.completeCaptchaVerification(withoutBinding)).toBeNull();
    expect(
      await cases.completeCaptchaVerification({
        ...completion,
        trap: { ...trap, caseRoleId: roleId },
      })
    ).toBeNull();
    expect(await cases.completeCaptchaVerification(completion)).toMatchObject({
      status: 'verified',
      resolved_by: 'drasil:captcha',
      metadata: {
        captcha_resolution: { challenge_id: challenge.id, generation: 1, protocol_revision: 1 },
      },
    });
    expect(await prisma.server_members.findFirstOrThrow()).toMatchObject({
      verification_status: 'verified',
      case_role_active: false,
      updated_by: 'drasil:captcha',
    });
    expect(
      await prisma.$queryRaw`
      SELECT v.resolved_at=m.last_verified_at AND v.resolved_at=m.last_status_change AND v.resolved_at>=c.passed_at AS committed
      FROM verification_events v JOIN server_members m ON m.server_id=v.server_id AND m.user_id=v.user_id
      JOIN captcha_challenges c ON c.verification_event_id=v.id WHERE v.id=${completion.id}::uuid`
    ).toEqual([{ committed: true }]);
    expect(await cases.completeCaptchaVerification(completion)).toBeNull();
  });

  it('settles the exact trap-only removal before the restoration sweep can discover it', async () => {
    const { cases, prisma } = getContext();

    const { completion } = await pass('restore', true);
    expect(await cases.completeCaptchaVerification(completion)).toMatchObject({
      status: 'verified',
    });
    await changeSettings({ role_gate_enabled: false });
    const snapshots = new RoleQuarantineSnapshotRepository(prisma);
    expect(await snapshots.findActiveCompletedForRestoration()).toEqual([]);
    expect(await prisma.role_quarantine_snapshots.findFirst()).toMatchObject({
      status: 'restored',
      restored_role_ids: [],
      metadata: { restore_skipped_roles: [{ role_id: roleId }] },
    });
  });

  it('sends for staff review without borrowing join or later restoration authority', async () => {
    const { challenges, prisma, cases } = getContext();

    const { target, completion, challenge, state } = await pass('staff');
    expect(challenge.pass_effect).toBe(CaptchaChallengePassEffect.EVIDENCE_ONLY);
    expect(await challenges.reviewTrapCheck({ ...target, phase: 'pass' })).toMatchObject({
      outcome: 'staff',
    });
    await prisma.moderation_protocols.update({
      where: { server_id: serverId },
      data: { revision: 2, state: publish('restore', state) },
    });
    expect(await cases.completeCaptchaVerification(completion)).toBeNull();
  });

  it('requires a published rule and the captured initial revision even before issuance', async () => {
    const { challenges, prisma } = getContext();

    const { subject, metadata } = await open('manual');
    const input = { ...subject, phase: 'issue' as const };
    expect(await challenges.reviewTrapCheck(input)).toMatchObject({ outcome: 'staff' });
    await prisma.moderation_protocols.deleteMany({ where: { server_id: serverId } });
    expect(await challenges.reviewTrapCheck(input)).toMatchObject({ outcome: 'staff' });
    await prisma.moderation_protocols.create({
      data: { server_id: serverId, revision: 1, state: publish('restore') },
    });
    await prisma.verification_events.update({
      where: { id: subject.verificationEventId },
      data: { metadata: { ...metadata, trap_protocol_revision: null } },
    });
    expect(await challenges.reviewTrapCheck(input)).toMatchObject({ outcome: 'staff' });
  });

  it('rejects a late delivery acknowledgement after an intervening report', async () => {
    const { challenges } = getContext();

    const { challenge, trap, target } = await issue();
    expect(await challenges.reviewTrapCheck({ ...target, phase: 'delivery' })).toMatchObject({
      outcome: 'send_check',
    });
    await signal('user_report');
    expect(await challenges.recordDelivery(challenge.id, 1, trap)).toBe(false);
    expect((await challenges.findById(challenge.id))?.delivered_at).toBeNull();
  });
});
