import {
  activateProtocol,
  currentProtocol,
  draftProtocol,
  emptyProtocolState,
  rehearseProtocol,
  type ProtocolState,
} from '@drasil/application';
import { trapReleaseMarker } from '../../repositories/trapCheck';
import type { PrismaClient } from '../../db/prisma';
import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengeRequestSource,
  DetectionType,
  VerificationStatus,
} from '../../repositories/types';
import { getPrismaClient } from '../testDb';

export const serverId = '910000000000000001';
export const userId = '910000000000000002';
export const roleId = '910000000000000003';
export const caseRoleId = '910000000000000004';
export const joinedAt = new Date('2026-01-01T00:00:00.000Z');

export const settings = {
  role_gate_enabled: true,
  honeypot_role_id: roleId,
  honeypot_role_response_mode: 'restrict',
  captcha_mode: 'manual',
  captcha_method: 'turnstile',
  captcha_method_revision: 2,
};

export function publish(
  mode: 'restore' | 'staff' | 'manual',
  state: ProtocolState = emptyProtocolState(serverId)
): ProtocolState {
  const actor = {
    guildId: serverId,
    userId: '910000000000000008',
    authority: 'admin' as const,
    channels: [],
    trapReady: true,
  };
  const draft = draftProtocol(state, { kind: 'trap', mode }, actor);
  return activateProtocol(
    state,
    rehearseProtocol(state, draft, actor),
    actor,
    currentProtocol(state).revision
  );
}

export function setupTrapChecks() {
  let prisma: PrismaClient;
  let challenges: CaptchaChallengeRepository;
  let cases: VerificationEventRepository;

  beforeEach(() => {
    prisma = getPrismaClient();
    challenges = new CaptchaChallengeRepository(prisma);
    cases = new VerificationEventRepository(prisma);
  });

  async function open(mode: 'restore' | 'staff' | 'manual' = 'restore') {
    await prisma.servers.create({
      data: {
        guild_id: serverId,
        case_role_id: caseRoleId,
        verification_channel_id: '910000000000000005',
        admin_channel_id: '910000000000000006',
        settings,
      },
    });
    await prisma.users.create({ data: { discord_id: userId, username: 'Example member' } });
    await prisma.server_members.create({
      data: { server_id: serverId, user_id: userId, join_date: joinedAt, case_role_active: true },
    });
    const state = mode === 'manual' ? publish('manual', publish('staff')) : publish(mode);
    await prisma.moderation_protocols.create({
      data: { server_id: serverId, revision: currentProtocol(state).revision, state },
    });
    const detection = await prisma.detection_events.create({
      data: {
        server_id: serverId,
        user_id: userId,
        detection_type: 'honeypot_role',
        confidence: 1,
        reasons: [],
        metadata: { type: 'honeypot_role', roleId, responseMode: 'restrict' },
      },
    });
    const metadata = {
      user_snapshot: { id: userId, joined_at: joinedAt.toISOString() },
      thread_type: 'verification',
      trap_protocol_revision: 1,
      trap_case_role_id: caseRoleId,
    };
    const event = await cases.createFromDetection(
      detection.id,
      serverId,
      userId,
      VerificationStatus.PENDING,
      metadata
    );
    await prisma.verification_events.update({
      where: { id: event.id },
      data: {
        thread_id: '910000000000000007',
        notification_channel_id: '910000000000000006',
        notification_message_id: '910000000000000009',
      },
    });
    const subject = {
      serverId,
      userId,
      verificationEventId: event.id,
      caseRevision: event.case_revision,
    };
    return { subject, detection, state, metadata };
  }

  async function issue(mode: 'restore' | 'staff' = 'restore', snapshot = false) {
    const fixture = await open(mode);
    const { subject } = fixture;
    if (snapshot)
      await prisma.role_quarantine_snapshots.create({
        data: {
          server_id: serverId,
          user_id: userId,
          verification_event_id: subject.verificationEventId,
          mode: 'on',
          original_role_ids: [roleId],
          planned_role_ids: [roleId],
          removed_role_ids: [roleId],
        },
      });
    const review = await challenges.reviewTrapCheck({ ...subject, phase: 'issue' });
    if (review.outcome !== 'send_check') throw new Error(review.reason);
    const trap = review.binding;
    const input = {
      ...subject,
      provider: trap.method,
      methodRevision: trap.methodRevision,
      trap,
      requestSource: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
      passEffect: trap.passEffect,
      tokenHash: 'trap-generation-1',
      expiresAt: new Date(Date.now() + 3600000),
    };
    const challenge = await challenges.create(input);
    const target = { ...subject, challengeId: challenge.id, generation: challenge.generation };
    return { ...fixture, challenge, trap, target, input };
  }

  async function pass(mode: 'restore' | 'staff' = 'restore', snapshot = false) {
    const fixture = await issue(mode, snapshot);
    const { challenge, trap, target, subject } = fixture;
    expect(await challenges.recordDelivery(challenge.id, 1, trap)).toBe(true);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE captcha_challenges SET status='passed', passed_at=now(),updated_at=now() WHERE id=${challenge.id}::uuid`;
      await tx.$executeRaw`INSERT INTO captcha_challenge_attempts
        (captcha_challenge_id,generation,submission_number,idempotency_key,validation_state,
        provider_success,discord_user_id,validated_at,consumes_submission)
        VALUES(${challenge.id}::uuid,1,1,'first','passed',true,${userId},now(),false)`;
    });
    const releaseAttemptId = 'bound-attempt';
    if (mode === 'restore')
      await cases.patchMetadata(
        subject.verificationEventId,
        {
          trap_release: trapReleaseMarker(
            trap,
            challenge.id,
            challenge.generation,
            releaseAttemptId
          ),
        },
        {
          expectedCaseRevision: subject.caseRevision,
          expectedTrapRelease: null,
          expectedTrapPass: challenge,
        }
      );
    const completion = {
      releaseAttemptId,
      id: subject.verificationEventId,
      serverId,
      userId,
      expectedCaseRevision: subject.caseRevision,
      challengeId: target.challengeId,
      generation: 1,
      resolvedAt: new Date(),
      resolvedBy: 'drasil:captcha',
      trap,
    };
    return { ...fixture, completion, target: { ...target, releaseAttemptId } };
  }

  const mutations = {
    'missing evidence': async ({ detection }: Fixture) => {
      await prisma.detection_events.update({
        where: { id: detection.id },
        data: { latest_verification_event_id: null },
      });
    },
    'wrong trap': async ({ detection }: Fixture) => {
      await prisma.detection_events.update({
        where: { id: detection.id },
        data: { metadata: { type: 'honeypot_role', roleId: caseRoleId, responseMode: 'restrict' } },
      });
    },
    'linked signal': async ({ subject }: Fixture) => {
      await signal('suspicious_content', subject.verificationEventId);
    },
    'unlinked report': async () => {
      await signal('user_report');
    },
    'unlinked concern': async () => {
      await signal('admin_flag');
    },
    'outstanding intake': async () => {
      await prisma.report_intakes.create({
        data: {
          server_id: serverId,
          reporter_id: userId,
          confirmed_target_user_id: userId,
          status: 'submitted',
        },
      });
    },
    'additional quarantine work': async ({ subject }: Fixture) => {
      await prisma.role_quarantine_snapshots.create({
        data: {
          server_id: serverId,
          user_id: userId,
          verification_event_id: subject.verificationEventId,
          mode: 'on',
          original_role_ids: [roleId, caseRoleId],
          planned_role_ids: [roleId, caseRoleId],
          removed_role_ids: [roleId, caseRoleId],
        },
      });
    },
    'another pending case': async () => {
      await cases.createFromDetection(null, serverId, userId, VerificationStatus.PENDING);
    },
    'reopened case': async ({ subject }: Fixture) => {
      await prisma.verification_events.update({
        where: { id: subject.verificationEventId },
        data: { case_revision: { increment: 1 } },
      });
    },
    'new membership': async () => {
      await prisma.server_members.updateMany({ data: { join_date: new Date() } });
    },
    'mismatched applied role': async ({ metadata, subject }: Fixture) => {
      await prisma.verification_events.update({
        where: { id: subject.verificationEventId },
        data: { metadata: { ...metadata, trap_case_role_id: roleId } },
      });
    },
    'unconfirmed role': async () => {
      await prisma.server_members.updateMany({ data: { case_role_active: false } });
    },
    'case action in progress': async ({ subject }: Fixture) => {
      await prisma.verification_events.update({
        where: { id: subject.verificationEventId },
        data: { containment_status: 'in_progress', quarantine_attempt_id: 'other' },
      });
    },
    'revised rule': async ({ state }: Fixture) => {
      await prisma.moderation_protocols.update({
        where: { server_id: serverId },
        data: { revision: 2, state: publish('staff', state) },
      });
    },
    'disabled check': async () => {
      await changeSettings({ captcha_mode: 'off' });
    },
    'disabled method': async () => {
      await changeSettings({ captcha_method: 'none' });
    },
    'method revision': async () => {
      await changeSettings({ captcha_method_revision: 3 });
    },
    'disabled role gate': async () => {
      await changeSettings({ role_gate_enabled: false });
    },
    'observed-only policy': async () => {
      await changeSettings({ honeypot_role_response_mode: 'notify_only' });
    },
  };

  type Fixture = Awaited<ReturnType<typeof open>>;

  async function changeSettings(patch: Record<string, string | number | boolean>) {
    await prisma.servers.update({
      where: { guild_id: serverId },
      data: { settings: { ...settings, ...patch } },
    });
  }

  async function signal(type: DetectionType | `${DetectionType}`, caseId?: string) {
    return prisma.detection_events.create({
      data: {
        user_id: userId,
        server_id: serverId,
        detection_type: type,
        latest_verification_event_id: caseId,
        confidence: 1,
        reasons: [],
      },
    });
  }

  return {
    getContext: () => ({ prisma, challenges, cases }),
    open,
    issue,
    pass,
    mutations,
    changeSettings,
    signal,
  };
}
