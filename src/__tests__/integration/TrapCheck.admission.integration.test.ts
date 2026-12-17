import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  VerificationStatus,
} from '../../repositories/types';
import { serverId, userId, setupTrapChecks } from './trapCheckTestHarness';

const integration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

integration('Trap check admission and release', () => {
  const { getContext, open, pass, mutations } = setupTrapChecks();

  it.each([
    'observed detection',
    'unrelated queue item',
    'newly admitted report',
    'untargeted intake',
  ] as const)(
    'serializes a concurrent report writer before resolving a trap case with %s',
    async (scenario) => {
      const { prisma, cases } = getContext();

      const { completion } = await pass();
      const reporter = '910000000000000080';
      await prisma.users.create({ data: { discord_id: reporter, username: 'Example reporter' } });
      const intake = await prisma.report_intakes.create({
        data: {
          server_id: serverId,
          reporter_id: reporter,
          status: scenario === 'observed detection' ? 'submitted' : 'collecting_evidence',
          thread_id: 'report-thread',
          confirmed_target_user_id: scenario === 'observed detection' ? userId : null,
        },
      });
      const detection =
        scenario === 'observed detection'
          ? await prisma.detection_events.create({
              data: {
                server_id: serverId,
                user_id: userId,
                detection_type: 'user_report',
                confidence: 1,
                reasons: [],
                metadata: { reportIntakeId: intake.id },
              },
            })
          : null;
      let resolution!: ReturnType<VerificationEventRepository['completeCaptchaVerification']>;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM report_intakes WHERE id=${intake.id}::uuid FOR UPDATE`;
        resolution = cases.completeCaptchaVerification(completion);
        void resolution.catch(() => undefined);
        // Observe the other transaction waiting on this writer before taking the next lock.
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i++) {
          const rows = await tx.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS(SELECT 1 FROM pg_locks
              WHERE NOT granted AND pid<>pg_backend_pid() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
          waiting = rows[0].waiting;
        }
        expect(waiting).toBe(true);
        if (detection) {
          await tx.$executeRaw`UPDATE detection_events SET metadata=metadata||'{"observed_action":"open_case"}'::jsonb WHERE id=${detection.id}::uuid`;
        } else if (scenario === 'unrelated queue item') {
          await tx.moderation_queue_items.create({
            data: {
              server_id: serverId,
              user_id: reporter,
              item_type: 'report_thread_attention',
              report_intake_id: intake.id,
              source_thread_id: intake.thread_id,
            },
          });
        } else {
          await tx.report_intakes.create({
            data: {
              server_id: serverId,
              reporter_id: reporter,
              status: scenario === 'untargeted intake' ? 'collecting_evidence' : 'submitted',
              confirmed_target_user_id: scenario === 'untargeted intake' ? null : userId,
            },
          });
        }
      });
      const result = await resolution;
      if (scenario === 'unrelated queue item') {
        expect(result?.status).toBe(VerificationStatus.VERIFIED);
        expect(
          await prisma.moderation_queue_items.count({ where: { report_intake_id: intake.id } })
        ).toBe(1);
      } else {
        expect(result).toBeNull();
        expect((await cases.findById(completion.id))?.status).toBe(VerificationStatus.PENDING);
      }
    }
  );

  it.each(Object.entries(mutations))('blocks issuance with %s', async (_name, mutate) => {
    const { challenges, prisma } = getContext();

    const fixture = await open();
    const { subject } = fixture;
    const initial = await challenges.reviewTrapCheck({ ...subject, phase: 'issue' });
    if (initial.outcome !== 'send_check') throw new Error(initial.reason);
    await mutate(fixture);
    expect(
      await challenges.reviewTrapCheck({ ...subject, phase: 'issue' }, initial.binding)
    ).toMatchObject({ outcome: 'staff' });
    await expect(
      challenges.create({
        ...subject,
        provider: 'turnstile',
        methodRevision: 2,
        trap: initial.binding,
        requestSource: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
        passEffect: initial.binding.passEffect,
        tokenHash: 'refused',
        expiresAt: new Date(Date.now() + 60000),
      })
    ).rejects.toThrow();
    expect(await prisma.captcha_challenges.count()).toBe(0);
  });

  it.each(Object.entries(mutations))(
    'rechecks %s at pass and final write',
    async (_name, mutate) => {
      const { challenges, cases } = getContext();

      const fixture = await pass();
      await mutate(fixture);
      expect(await challenges.reviewTrapCheck({ ...fixture.target, phase: 'pass' })).toMatchObject({
        outcome: 'staff',
      });
      expect(await cases.completeCaptchaVerification(fixture.completion)).toBeNull();
      expect((await cases.findById(fixture.completion.id))?.status).toBe(
        VerificationStatus.PENDING
      );
    }
  );

  it.each([
    'undelivered',
    'failed',
    'no attempt',
    'wrong member',
    'failed earlier',
    'wrong generation',
    'missing receipt',
    'stale phase',
    'failed provider',
    'missing prior attempt',
    'attempt before delivery',
  ])('rejects %s at release', async (reason) => {
    const { prisma, challenges, cases } = getContext();

    const { target, completion } = await pass();
    if (reason === 'no attempt') await prisma.captcha_challenge_attempts.deleteMany();
    if (reason === 'failed provider')
      await prisma.captcha_challenge_attempts.updateMany({
        data: { provider_error_codes: ['failed'] },
      });
    if (reason === 'attempt before delivery') {
      expect(
        await prisma.$executeRaw`
        UPDATE captcha_challenge_attempts a
        SET created_at = c.delivered_at - interval '1 second'
        FROM captcha_challenges c
        WHERE a.captcha_challenge_id = c.id AND c.id = ${target.challengeId}::uuid
      `
      ).toBe(1);
    }
    if (reason === 'missing prior attempt')
      await prisma.captcha_challenge_attempts.updateMany({ data: { submission_number: 2 } });
    if (reason === 'wrong member')
      await prisma.captcha_challenge_attempts.updateMany({ data: { discord_user_id: serverId } });
    if (reason === 'wrong generation')
      await prisma.captcha_challenge_attempts.updateMany({ data: { generation: 2 } });
    if (reason === 'failed earlier')
      await prisma.captcha_challenges.updateMany({ data: { submission_count: 1 } });
    if (reason === 'undelivered')
      await prisma.captcha_challenges.updateMany({ data: { delivered_at: null } });
    if (reason === 'failed')
      await prisma.captcha_challenges.updateMany({
        data: { delivery_error_code: 'discord_delivery_failed' },
      });
    if (reason === 'missing receipt') await prisma.captcha_challenge_requests.deleteMany();
    if (reason === 'stale phase')
      await prisma.captcha_challenges.updateMany({
        data: { status: CaptchaChallengeStatus.CANCELLED },
      });
    expect(await challenges.reviewTrapCheck({ ...target, phase: 'pass' })).toMatchObject({
      outcome: 'staff',
    });
    expect(await cases.completeCaptchaVerification(completion)).toBeNull();
  });
});
