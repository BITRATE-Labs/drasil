import { ReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { ReportIntakeEvidenceKind } from '../../repositories/types';
import { getPrismaClient } from '../testDb';

export const now = new Date('2026-11-03T00:00:00.000Z');

export const due = new Date('2026-11-03T00:00:15.000Z');

export const outcome = {
  kind: 'admin_review' as const,
  reason: 'no_match' as const,
  candidates: [],
  coverage: { kind: 'unavailable' as const, reason: 'transport' as const },
  includedEvidenceIds: [],
  excludedEvidenceIds: [],
};

export async function fixture(metadata: Record<string, unknown> = { unrelated: 'kept' }) {
  const prisma = getPrismaClient();
  await new ServerRepository(prisma).getOrCreateServer('guild-processing');
  await new ServerRepository(prisma).updateSettings('guild-processing', {
    report_intake_staged_enabled: true,
  });
  await new UserRepository(prisma).getOrCreateUser('reporter-processing', 'reporter', now);
  const repository = new ReportIntakeRepository(prisma);
  const intake = await repository.create({
    serverId: 'guild-processing',
    reporterId: 'reporter-processing',
    metadata,
  });
  const batch = {
    intakeId: intake.id,
    sourceMessageId: 'message',
    sourceChannelId: 'thread',
    sourceAuthorId: 'reporter-processing',
    sourceVersion: 1,
    sourceFingerprint: 'v1',
    observedAt: now,
    editedAt: null,
    operation: 'upsert' as const,
    evidence: [
      {
        kind: ReportIntakeEvidenceKind.REPORTER_TEXT,
        content: 'evidence',
        metadata: { retained: true },
      },
    ],
  };
  return { prisma, repository, intake, batch };
}

export function matchedCandidate() {
  return {
    candidateId: 'candidate',
    discordUserId: 'user',
    serverId: 'guild-processing',
    username: 'name',
    globalName: null,
    nickname: null,
    displayName: 'name',
    avatarUrl: null,
    subjectMatches: [{ subjectId: 'subject', sourceRefs: [], matchedFields: ['userId' as const] }],
    sourceRefs: [],
    matchedFields: ['userId' as const],
  };
}
