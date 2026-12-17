import type {
  RestrictionAudit,
  IntegrityAuditFindingSeverity,
  IntegrityAuditFinding,
} from '@drasil/application';
import type {
  IntegrityAuditModerationQueueItem,
  IntegrityAuditVerificationEvent,
} from '../repositories/IntegrityAuditRepository';
import type { GuildMember, GuildBan } from 'discord.js';

interface FetchFound<T> {
  readonly status: 'found';
  readonly value: T;
}

interface FetchMissing {
  readonly status: 'missing';
}

interface FetchFailed {
  readonly status: 'failed';
  readonly detail: string;
}

export type FetchResult<T> = FetchFound<T> | FetchMissing | FetchFailed;

export interface LiveUserState {
  readonly userId: string;
  readonly member: FetchResult<GuildMember>;
  readonly ban: FetchResult<GuildBan>;
}

export function addRestrictionFindings(
  restrictionAudit: RestrictionAudit,
  userId: string | undefined,
  findings: IntegrityAuditFinding[]
): void {
  for (const assessment of [
    restrictionAudit.setup,
    ...restrictionAudit.cases.filter((c) => !userId || c.userId === userId),
  ]) {
    for (const finding of assessment.findings)
      findings.push({
        severity: finding.kind === 'limitation' ? 'warning' : 'error',
        code: `restriction_${finding.code}`,
        subject: finding.channelId ?? 'restriction scope',
        detail: `Restriction audit: ${finding.code.replace(/_/g, ' ')}.`,
        ...(finding.userId ? { userId: finding.userId } : {}),
        ...('caseId' in assessment && typeof assessment.caseId === 'string'
          ? { verificationEventId: assessment.caseId }
          : {}),
      });
  }
  if (
    restrictionAudit.coverage.some((c) => c.area !== 'parent_content' && c.state !== 'complete') &&
    !findings.some((f) => f.code === 'restriction_metadata_unavailable')
  )
    findings.push({
      severity: 'error',
      code: 'restriction_metadata_unavailable',
      subject: 'restriction scope',
      detail: 'Required restriction metadata is unavailable.',
    });
}

export function buildCaseFinding(
  severity: IntegrityAuditFindingSeverity,
  code: string,
  verificationEvent: IntegrityAuditVerificationEvent,
  detail: string
): IntegrityAuditFinding {
  return {
    severity,
    code,
    subject: `case ${verificationEvent.id}`,
    detail,
    userId: verificationEvent.user_id,
    verificationEventId: verificationEvent.id,
  };
}

export function queueWarning(
  item: IntegrityAuditModerationQueueItem,
  code: string,
  detail: string
): IntegrityAuditFinding {
  return {
    severity: 'warning',
    code,
    subject: `queue item ${item.id}`,
    detail,
    userId: item.user_id,
    verificationEventId: item.verification_event_id ?? undefined,
  };
}

export function addLiveUserFetchFindings(
  liveUsers: Map<string, LiveUserState>,
  findings: IntegrityAuditFinding[]
): void {
  for (const [userId, liveUser] of liveUsers) {
    if (liveUser.member.status === 'failed') {
      findings.push({
        severity: 'warning',
        code: 'member_fetch_failed',
        subject: `member ${userId}`,
        detail: liveUser.member.detail,
        userId,
      });
    }
    if (liveUser.ban.status === 'failed') {
      findings.push({
        severity: 'warning',
        code: 'ban_fetch_failed',
        subject: `member ${userId}`,
        detail: liveUser.ban.detail,
        userId,
      });
    }
  }
}
