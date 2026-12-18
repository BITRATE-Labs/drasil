import { PrismaClient } from '../../db/prisma';
import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { DetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengePassEffect,
  CaptchaProvider,
  CaptchaChallengeRequestSource,
  DetectionType,
  VerificationStatus,
  CaptchaChallengeStatus,
  ModerationActionRequestType,
} from '../../repositories/types';
import { getPrismaClient } from '../testDb';

export const describeIntegration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

export async function createCaptchaCase(
  prisma: PrismaClient,
  serverId: string,
  userId: string,
  settings: Record<string, string | number> = { captcha_mode: 'manual' }
) {
  const servers = new ServerRepository(prisma);
  const users = new UserRepository(prisma);
  const detections = new DetectionEventsRepository(prisma);
  const verifications = new VerificationEventRepository(prisma);
  await servers.getOrCreateServer(serverId);
  await prisma.servers.update({
    where: { guild_id: serverId },
    data: { settings },
  });
  await users.getOrCreateUser(userId, 'captcha-target');
  const detection = await detections.create({
    server_id: serverId,
    user_id: userId,
    detection_type: DetectionType.NEW_ACCOUNT,
    confidence: 0.9,
    reasons: ['New account'],
    detected_at: new Date(),
  });
  const verification = await verifications.createFromDetection(
    detection.id,
    serverId,
    userId,
    VerificationStatus.PENDING
  );
  return { detection, detections, verification };
}

export function setupCaptchaChallenges() {
  let prisma: PrismaClient;

  beforeEach(() => {
    prisma = getPrismaClient();
  });

  function createCase(serverId: string, userId: string) {
    return createCaptchaCase(prisma, serverId, userId);
  }

  type CaseVerification = Awaited<ReturnType<typeof createCase>>['verification'];

  type ChallengeInput = Parameters<CaptchaChallengeRepository['create']>[0];

  type CompletionInput = Parameters<VerificationEventRepository['completeCaptchaVerification']>[0];

  function challengeInput(
    verification: CaseVerification,
    input: Pick<ChallengeInput, 'tokenHash' | 'expiresAt'> & Partial<ChallengeInput>
  ): ChallengeInput {
    return {
      verificationEventId: verification.id,
      serverId: verification.server_id,
      userId: verification.user_id,
      requestSource: CaptchaChallengeRequestSource.MODERATOR,
      passEffect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      provider: CaptchaProvider.TURNSTILE,
      methodRevision: 0,
      caseRevision: verification.case_revision,
      ...input,
    };
  }

  function automaticJoinChallenge(
    verification: CaseVerification,
    tokenHash: string,
    expiresAt = new Date(Date.now() + 60_000)
  ): ChallengeInput {
    return challengeInput(verification, {
      requestSource: CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN,
      passEffect: CaptchaChallengePassEffect.VERIFY_JOIN_ONLY,
      tokenHash,
      expiresAt,
    });
  }

  function completionInput(
    verification: CaseVerification,
    input: Pick<CompletionInput, 'challengeId' | 'generation' | 'resolvedAt'>
  ): CompletionInput {
    return {
      id: verification.id,
      expectedCaseRevision: verification.case_revision,
      serverId: verification.server_id,
      userId: verification.user_id,
      resolvedBy: 'drasil:captcha',
      ...input,
    };
  }

  async function markPassed(challengeId: string) {
    await prisma.captcha_challenges.update({
      where: { id: challengeId },
      data: { status: CaptchaChallengeStatus.PASSED, passed_at: new Date() },
    });
  }

  async function orderUpdates(earlier: string, later: string) {
    await prisma.captcha_challenges.update({
      where: { id: earlier },
      data: { updated_at: new Date('2026-08-18T10:00:00.000Z') },
    });
    await prisma.captcha_challenges.update({
      where: { id: later },
      data: { updated_at: new Date('2026-08-18T11:00:00.000Z') },
    });
  }

  function attentionRequest(
    verification: CaseVerification,
    challengeId: string,
    idempotencyKey: string,
    reason: 'expired' | 'cancelled'
  ) {
    return {
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey,
      metadata: { challenge_id: challengeId, generation: 1, reason: reason },
    };
  }

  function completionForChallenge(
    verification: CaseVerification,
    challenge: { id: string; generation: number }
  ) {
    return completionInput(verification, {
      challengeId: challenge.id,
      generation: challenge.generation,
      resolvedAt: new Date(),
    });
  }

  async function enableAutomaticCaptchaResolution(serverId: string): Promise<void> {
    const servers = new ServerRepository(prisma);
    await servers.updateSettings(
      serverId,
      {
        captcha_mode: 'suspicious_join',
        captcha_pass_action: 'verify_join_only',
      },
      { turnstile: true, discord_image: true }
    );
  }

  async function enableManualCaptcha(serverId: string): Promise<void> {
    const servers = new ServerRepository(prisma);
    await servers.updateSettings(
      serverId,
      { captcha_mode: 'manual' },
      { turnstile: true, discord_image: true }
    );
  }

  return {
    getContext: () => ({ prisma }),
    createCase,
    challengeInput,
    automaticJoinChallenge,
    completionInput,
    markPassed,
    orderUpdates,
    attentionRequest,
    completionForChallenge,
    enableAutomaticCaptchaResolution,
    enableManualCaptcha,
  };
}
