import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengePassEffect,
  CaptchaProvider,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  DetectionType,
  VerificationStatus,
} from '../../repositories/types';
import {
  CAPTCHA_PRESENTATION_ATTEMPT_PREFIX,
  CASE_TERMINAL_ACTION_ATTEMPT_PREFIX,
} from '../../utils/caseRoleRelease';
import {
  setupCaptchaChallenges,
  describeIntegration,
} from './captchaChallengeRepositoryTestHarness';

describeIntegration('CaptchaChallengeRepository (integration)', () => {
  const {
    getContext,
    createCase,
    challengeInput,
    automaticJoinChallenge,
    completionInput,
    enableAutomaticCaptchaResolution,
    markPassed,
    completionForChallenge,
  } = setupCaptchaChallenges();

  it('refuses exact-case CAPTCHA completion while another case is pending', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-exact-case',
      'user-captcha-exact-case'
    );
    const verifications = new VerificationEventRepository(prisma);
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableAutomaticCaptchaResolution(verification.server_id);
    const challenge = await challenges.create(
      automaticJoinChallenge(verification, 'exact-case-hash')
    );
    const otherCase = await verifications.createFromDetection(
      null,
      verification.server_id,
      verification.user_id,
      VerificationStatus.PENDING
    );
    const completion = completionForChallenge(verification, challenge);

    await expect(verifications.completeCaptchaVerification(completion)).resolves.toBeNull();
    await markPassed(challenge.id);
    await expect(
      verifications.completeCaptchaVerification({
        ...completion,
        challengeId: '2e35afe7-51bf-4b57-8807-699946696aa2',
      })
    ).resolves.toBeNull();
    await expect(
      verifications.completeCaptchaVerification({
        ...completion,
        generation: challenge.generation + 1,
      })
    ).resolves.toBeNull();
    await expect(verifications.completeCaptchaVerification(completion)).resolves.toBeNull();
    await verifications.update(otherCase.id, {
      resolved_at: new Date(),
      resolved_by: 'moderator-1',
      status: VerificationStatus.VERIFIED,
    });
    await verifications.update(verification.id, {
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: 'quarantine-race',
      quarantine_lease_renewed_at: new Date(),
      parked_at: new Date(),
      parked_by: 'moderator-2',
    });
    await expect(verifications.completeCaptchaVerification(completion)).resolves.toBeNull();
    await verifications.update(verification.id, {
      containment_status: CaseContainmentStatus.INCOMPLETE,
    });
    await expect(verifications.completeCaptchaVerification(completion)).resolves.toEqual(
      expect.objectContaining({
        id: verification.id,
        quarantine_attempt_id: null,
        quarantine_lease_renewed_at: null,
        parked_at: null,
        parked_by: null,
        resolved_by: 'drasil:captcha',
        status: VerificationStatus.VERIFIED,
      })
    );
  });

  it('rechecks automatic CAPTCHA resolution policy in the completion transaction', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-policy-fence',
      'user-captcha-policy-fence'
    );
    const servers = new ServerRepository(prisma);
    const challenges = new CaptchaChallengeRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    await enableAutomaticCaptchaResolution(verification.server_id);
    const challenge = await challenges.create(
      automaticJoinChallenge(verification, 'policy-fence-hash')
    );
    await markPassed(challenge.id);
    const completion = completionForChallenge(verification, challenge);

    await servers.updateSettings(verification.server_id, {
      captcha_pass_action: 'evidence_only',
    });
    await expect(verifications.completeCaptchaVerification(completion)).resolves.toBeNull();
    await servers.updateSettings(
      verification.server_id,
      {
        captcha_mode: 'off',
        captcha_pass_action: 'verify_join_only',
      },
      { turnstile: true, discord_image: true }
    );
    await expect(verifications.completeCaptchaVerification(completion)).resolves.toBeNull();
    await enableAutomaticCaptchaResolution(verification.server_id);
    await expect(verifications.completeCaptchaVerification(completion)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.VERIFIED })
    );
  });

  it('serializes automatic CAPTCHA completion with a concurrent policy change', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-policy-serialization',
      'user-captcha-policy-serialization'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    await enableAutomaticCaptchaResolution(verification.server_id);
    const challenge = await challenges.create(
      automaticJoinChallenge(verification, 'policy-serialization-hash')
    );
    await markPassed(challenge.id);
    const completion = completionForChallenge(verification, challenge);
    let completionSettled = false;
    let completionPromise!: ReturnType<VerificationEventRepository['completeCaptchaVerification']>;

    await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT guild_id
        FROM servers
        WHERE guild_id = ${verification.server_id}
        FOR UPDATE
      `;
      completionPromise = verifications.completeCaptchaVerification(completion).finally(() => {
        completionSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(completionSettled).toBe(false);
      await transaction.$executeRaw`
        UPDATE servers
        SET settings = jsonb_set(settings, '{captcha_mode}', '"off"'::jsonb)
        WHERE guild_id = ${verification.server_id}
      `;
    });
    await expect(completionPromise).resolves.toBeNull();
    await expect(verifications.findById(verification.id)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.PENDING })
    );
  });

  it.each([
    { captcha_method: 'none', captcha_mode: 'suspicious_join' },
    { captcha_method: null, captcha_mode: 'suspicious_join' },
    { captcha_method: 'discord_image', captcha_mode: 'manual' },
    { captcha_method: 'turnstile', captcha_mode: 'manual', captcha_method_revision: 2 },
  ])('fences issue, retry, delivery and expiry for changed settings %j', async (settings) => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-disabled-paths', 'user-disabled-paths');
    const repository = new CaptchaChallengeRepository(prisma);
    const input = challengeInput(verification, {
      tokenHash: 'disabled-paths',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const challenge = await repository.create(input);
    await prisma.captcha_challenges.update({
      where: { id: challenge.id },
      data: { updated_at: new Date(0) },
    });
    await prisma.servers.update({
      where: { guild_id: verification.server_id },
      data: { settings },
    });
    await expect(repository.create({ ...input, tokenHash: 'another-issue' })).rejects.toThrow(
      /changed/
    );
    await expect(
      repository.retry({ ...input, expectedChallengeId: challenge.id, expectedGeneration: 1 })
    ).rejects.toThrow(/changed/);
    await expect(repository.recordDelivery(challenge.id, 1)).resolves.toBe(false);
    await expect(
      repository.recordDeliveryFailure(challenge.id, 1, 'delivery_failed')
    ).resolves.toBe(false);
    await expect(repository.markStaleUndelivered(new Date(), 10)).resolves.toEqual([]);
    await prisma.captcha_challenges.update({
      where: { id: challenge.id },
      data: { expires_at: new Date(0) },
    });
    await expect(repository.expirePending(new Date(), 10)).resolves.toEqual([]);
    await expect(repository.cancelPendingForDisabledServers(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id, status: 'cancelled' }),
    ]);
  });

  it('allows selected image automatic join resolution and holds new non-join evidence', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-image-policy', 'user-image-policy');
    const servers = new ServerRepository(prisma);
    await servers.updateSettings(
      verification.server_id,
      {
        captcha_method: 'discord_image',
        captcha_mode: 'suspicious_join',
        captcha_pass_action: 'verify_join_only',
      },
      { turnstile: true, discord_image: true }
    );
    const challenge = await new CaptchaChallengeRepository(prisma).create(
      challengeInput(verification, {
        requestSource: CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN,
        passEffect: CaptchaChallengePassEffect.VERIFY_JOIN_ONLY,
        provider: CaptchaProvider.DISCORD_IMAGE,
        methodRevision: 1,
        tokenHash: 'image-policy',
        expiresAt: new Date(Date.now() + 60_000),
      })
    );
    await markPassed(challenge.id);
    const completion = completionInput(verification, {
      challengeId: challenge.id,
      generation: 1,
      resolvedAt: new Date(),
    });
    const events = new VerificationEventRepository(prisma);
    await prisma.detection_events.updateMany({
      where: { latest_verification_event_id: verification.id },
      data: { detection_type: DetectionType.SUSPICIOUS_CONTENT },
    });
    await expect(events.completeCaptchaVerification(completion)).resolves.toBeNull();
    await prisma.detection_events.updateMany({
      where: { latest_verification_event_id: verification.id },
      data: { detection_type: DetectionType.NEW_ACCOUNT },
    });
    await expect(events.completeCaptchaVerification(completion)).resolves.toMatchObject({
      status: 'verified',
    });
  });

  it.each(['none', 'discord_image', 'round_trip'] as const)(
    'holds old passed evidence after method change %s',
    async (method) => {
      const { prisma } = getContext();

      const { verification } = await createCase('guild-method-fence', 'user-method-fence');
      await enableAutomaticCaptchaResolution(verification.server_id);
      const challenges = new CaptchaChallengeRepository(prisma);
      const challenge = await challenges.create(
        automaticJoinChallenge(verification, 'method-fence')
      );
      await markPassed(challenge.id);
      // Keep the passed generation. Settings changes must hold evidence even when no pending generation is cancelled.
      const servers = new ServerRepository(prisma);
      await servers.updateSettings(
        verification.server_id,
        { captcha_method: method === 'none' ? 'none' : 'discord_image' },
        { turnstile: true, discord_image: true }
      );
      if (method === 'round_trip')
        await servers.updateSettings(
          verification.server_id,
          { captcha_method: 'turnstile' },
          { turnstile: true, discord_image: true }
        );
      await expect(
        new VerificationEventRepository(prisma).completeCaptchaVerification(
          completionInput(verification, {
            challengeId: challenge.id,
            generation: 1,
            resolvedAt: new Date(),
          })
        )
      ).resolves.toBeNull();
      expect(await challenges.findById(challenge.id)).toMatchObject({
        status: CaptchaChallengeStatus.PASSED,
      });
    }
  );

  it('rereads method revision after a server-lock wait even when the selected method returns to Turnstile', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-revision-race', 'user-revision-race');
    await enableAutomaticCaptchaResolution(verification.server_id);
    const challenge = await new CaptchaChallengeRepository(prisma).create(
      automaticJoinChallenge(verification, 'revision-race')
    );
    await markPassed(challenge.id);
    let completion!: ReturnType<VerificationEventRepository['completeCaptchaVerification']>;
    let settled = false;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`select guild_id from servers where guild_id=${verification.server_id} for update`;
      completion = new VerificationEventRepository(prisma)
        .completeCaptchaVerification(
          completionInput(verification, {
            challengeId: challenge.id,
            generation: 1,
            resolvedAt: new Date(),
          })
        )
        .finally(() => {
          settled = true;
        });
      void completion.catch(() => undefined);
      // Observe a real blocked resolver before committing the settings update.
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        await tx.$queryRaw`select pg_stat_clear_snapshot()::text`;
        const rows = await tx.$queryRaw<
          Array<{ waiting: boolean }>
        >`select exists(select 1 from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and wait_event_type='Lock' and query like '%FROM servers AS server%') as waiting`;
        waiting = rows[0].waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      expect(settled).toBe(false);
      await tx.$executeRaw`update servers set settings=settings || '{"captcha_method":"turnstile","captcha_method_revision":2}'::jsonb where guild_id=${verification.server_id}`;
    });
    await expect(completion).resolves.toBeNull();
    expect(await new VerificationEventRepository(prisma).findById(verification.id)).toMatchObject({
      status: VerificationStatus.PENDING,
    });
  });

  it('fences CAPTCHA pass presentation against moderator terminal actions', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-presentation-fence',
      'user-captcha-presentation-fence'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'presentation-fence-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await markPassed(challenge.id);
    const presentationAttemptId = `${CAPTCHA_PRESENTATION_ATTEMPT_PREFIX}${challenge.id}:${challenge.generation}:passed`;

    await expect(
      verifications.claimCaptchaPresentation({
        id: verification.id,
        serverId: verification.server_id,
        userId: verification.user_id,
        challengeId: challenge.id,
        generation: challenge.generation,
        expectedStatus: CaptchaChallengeStatus.PASSED,
        attemptId: presentationAttemptId,
      })
    ).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: presentationAttemptId,
      })
    );
    const stalePresentationLease = new Date('2026-08-18T11:00:00.000Z');
    await prisma.verification_events.update({
      where: { id: verification.id },
      data: { quarantine_lease_renewed_at: stalePresentationLease },
    });
    await expect(
      verifications.findExpiredQuarantineAttempts(new Date('2026-08-18T12:00:00.000Z'))
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: verification.id,
          quarantine_attempt_id: presentationAttemptId,
        }),
      ])
    );
    await expect(
      verifications.claimQuarantineAttempt(
        verification.id,
        verification.server_id,
        verification.user_id,
        'quarantine-attempt',
        new Date(Date.now() + 60_000)
      )
    ).resolves.toBeNull();
    await expect(
      verifications.claimTerminalActions(
        [verification.id],
        verification.server_id,
        verification.user_id,
        `${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}moderator`
      )
    ).resolves.toBeNull();
    await expect(
      verifications.update(verification.id, {
        status: VerificationStatus.CLOSED_NO_ACTION,
      })
    ).resolves.toBeNull();

    await expect(
      verifications.updateQuarantineAttempt(verification.id, presentationAttemptId, {
        case_kind: CaseKind.STANDARD,
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        parked_at: null,
        parked_by: null,
      })
    ).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        quarantine_attempt_id: null,
        status: VerificationStatus.PENDING,
      })
    );
    await prisma.captcha_challenges.update({
      where: { id: challenge.id },
      data: { status: CaptchaChallengeStatus.EXPIRED },
    });
    const expiredPresentationAttemptId = `${CAPTCHA_PRESENTATION_ATTEMPT_PREFIX}${challenge.id}:${challenge.generation}:expired`;
    await expect(
      verifications.claimCaptchaPresentation({
        id: verification.id,
        serverId: verification.server_id,
        userId: verification.user_id,
        challengeId: challenge.id,
        generation: challenge.generation,
        expectedStatus: CaptchaChallengeStatus.EXPIRED,
        attemptId: expiredPresentationAttemptId,
      })
    ).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: expiredPresentationAttemptId,
      })
    );
    await expect(
      verifications.updateQuarantineAttempt(verification.id, expiredPresentationAttemptId, {
        case_kind: CaseKind.STANDARD,
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        parked_at: null,
        parked_by: null,
      })
    ).resolves.toEqual(expect.objectContaining({ status: VerificationStatus.PENDING }));
    await expect(
      verifications.claimTerminalActions(
        [verification.id],
        verification.server_id,
        verification.user_id,
        `${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}moderator`
      )
    ).resolves.toEqual([expect.objectContaining({ id: verification.id })]);
  });
});
