import { cookies } from 'next/headers';
import { isWebE2eFixtureMode } from './e2eFixtures';
import type {
  ModerationActionRequestSummary,
  ObservedBanResult,
} from './moderationActionRequestDataAdapter';
const cookieName = 'drasil-fixture-report-ban';

function fixtureBanSummary(status: ObservedBanResult['status'] | 'queued', id: string) {
  if (status === 'banned') return 'Banned.';
  if (status === 'banned_updates_pending') return 'Banned. Report updates are still pending.';

  if (status === 'ban_outcome_unknown')
    return `Ban outcome needs review. Operation: ${id}. Use /review-report-ban operation:${id} reason:<review reason> if no current ban exists.`;

  if (status === 'ban_reviewed_no_current_ban')
    return 'Reviewed: no current ban, historical outcome uncertain. Matching claims released.';

  return 'Ban queued for Drasil.';
}

export function fixtureReportBanRequest(
  reportId: string,
  targetUserId: string,
  status: ObservedBanResult['status'] | 'queued'
): ModerationActionRequestSummary {
  const id = `fixture-report-ban-${reportId}`;
  const timestamp = '2026-10-15T00:00:00.000Z';
  return {
    id,
    actionType: 'ban_observed_detection',
    actorSurface: 'web_report',
    completedAt: status === 'banned' ? timestamp : null,
    detectionEventId: 'det-report-1',
    failedAt: null,
    lastError: null,
    messageDeletionJobId: null,
    reportIntakeId: reportId,
    requestedAction: 'ban_user',
    requestedAt: timestamp,

    resultSummary: fixtureBanSummary(status, id),

    status: status === 'queued' ? 'queued' : status === 'banned' ? 'completed' : 'failed',
    targetUserId,
    updatedAt: timestamp,
    verificationEventId: null,
    observedBanResult:
      status === 'queued'
        ? null
        : status === 'banned' || status === 'already_handled'
          ? { status }
          : { status, operationId: id },
  };
}
export async function queueFixtureReportBan(
  reportId: string
): Promise<{ id: string; status: 'queued' }> {
  if (!isWebE2eFixtureMode()) throw new Error('Fixture mode required.');
  (await cookies()).set(cookieName, JSON.stringify({ reportId, startedAt: Date.now() }), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/admin',
    maxAge: 120,
  });
  return { id: `fixture-report-ban-${reportId}`, status: 'queued' };
}
export async function readFixtureReportBan(): Promise<ModerationActionRequestSummary | null> {
  if (!isWebE2eFixtureMode()) return null;
  const value = (await cookies()).get(cookieName)?.value;
  if (!value) return null;
  const state: unknown = JSON.parse(value);
  if (
    !state ||
    typeof state !== 'object' ||
    !('reportId' in state) ||
    typeof state.reportId !== 'string' ||
    !('startedAt' in state) ||
    typeof state.startedAt !== 'number'
  )
    return null;
  return fixtureReportBanRequest(
    state.reportId,
    'user-300',
    Date.now() - state.startedAt >= 8000 ? 'banned' : 'queued'
  );
}
