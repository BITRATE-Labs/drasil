import {
  getVerificationActionFailures,
  readCaseMetadata,
  type RoleGateResolutionResult,
} from '@drasil/application';
import type { Guild } from 'discord.js';
import type { CaseAutoDismissalOutcome } from '../../repositories/CaseAutoDismissalRepository';
import { VerificationStatus, type VerificationEvent } from '../../repositories/types';
import { DISCORD_UNKNOWN_MEMBER_ERROR_CODE, isDiscordErrorCode } from '../../utils/discordErrors';

export type MemberObservation =
  | { readonly kind: 'present'; readonly roleIds: readonly string[] }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable'; readonly error: string };

const ERROR_DETAIL_LIMIT = 200;
const INCOMPLETE_RESTORE_STATUSES = new Set([
  'partially_restored',
  'held_pending_case',
  'abandoned_membership_changed',
  'failed',
]);

export function errorDetail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, ERROR_DETAIL_LIMIT);
}

/** Only Discord's Unknown Member proves departure; any other failure leaves access unknown. */
export async function observeMember(guild: Guild, userId: string): Promise<MemberObservation> {
  try {
    const member = await guild.members.fetch({ user: userId, force: true });
    return { kind: 'present', roleIds: [...member.roles.cache.keys()] };
  } catch (error) {
    return isDiscordErrorCode(error, DISCORD_UNKNOWN_MEMBER_ERROR_CODE)
      ? { kind: 'absent' }
      : { kind: 'unavailable', error: errorDetail(error) };
  }
}

export interface DismissalEvidence {
  readonly before: Exclude<MemberObservation, { kind: 'unavailable' }>;
  readonly after: MemberObservation;
  readonly caseRoleId: string | null;
  readonly closeError: string | null;
  /** Fresh reads of the claimed cases after the close attempt. */
  readonly cases: readonly (VerificationEvent | null)[];
  readonly startedAt: Date;
  /** Null when the role gate did not run, for example because its preview failed. */
  readonly roleGate: Pick<RoleGateResolutionResult, 'results' | 'warnings'> | null;
  /** Whether a role snapshot is still active after the close; null when it could not be read. */
  readonly activeSnapshot: boolean | null;
}

export interface DismissalClassification {
  readonly outcome: CaseAutoDismissalOutcome;
  readonly detail: Record<string, unknown>;
}

interface RestoreFacts {
  readonly status: string | null;
  readonly restoredRoleIds: readonly string[];
  /** A thrown restore leaves only an action failure, never a restore record. */
  readonly failureRecorded: boolean;
}

function restoreFailureRecorded(
  cases: readonly (VerificationEvent | null)[],
  startedAt: Date
): boolean {
  return cases.some((event) =>
    getVerificationActionFailures(event?.metadata).some(
      (failure) =>
        failure.action === 'role_quarantine' && Date.parse(failure.at) >= startedAt.getTime()
    )
  );
}

// Restoration lands in case metadata; ignore records left by an earlier close of this case.
function readRestore(cases: readonly (VerificationEvent | null)[], startedAt: Date): RestoreFacts {
  const failureRecorded = restoreFailureRecorded(cases, startedAt);
  for (const event of cases) {
    const restore = readCaseMetadata(readCaseMetadata(event?.metadata).role_quarantine).restore;
    const record = readCaseMetadata(restore);
    const at = typeof record.at === 'string' ? Date.parse(record.at) : NaN;
    if (Number.isFinite(at) && at >= startedAt.getTime()) {
      return {
        status: typeof record.status === 'string' ? record.status : null,
        restoredRoleIds: Array.isArray(record.restored_role_ids)
          ? record.restored_role_ids.filter((id): id is string => typeof id === 'string')
          : [],
        failureRecorded,
      };
    }
  }
  return { status: null, restoredRoleIds: [], failureRecorded };
}

function hasRole(observation: MemberObservation, roleId: string | null): boolean {
  return observation.kind === 'present' && roleId !== null && observation.roleIds.includes(roleId);
}

function casesClosed(cases: readonly (VerificationEvent | null)[]): boolean {
  return cases.every((event) => event !== null && event.status !== VerificationStatus.PENDING);
}

function accessDetail(evidence: DismissalEvidence, restore: RestoreFacts): Record<string, unknown> {
  const { before, after, caseRoleId } = evidence;
  return {
    before: { present: before.kind === 'present', case_role: hasRole(before, caseRoleId) },
    after:
      after.kind === 'unavailable'
        ? { observed: false, error: after.error }
        : { present: after.kind === 'present', case_role: hasRole(after, caseRoleId) },
    case_open: !casesClosed(evidence.cases),
    restore_status: restore.status,
    role_gate: (evidence.roleGate?.results ?? []).map((result) => ({
      role_id: result.roleId,
      operation: result.operation,
      status: result.status,
    })),
  };
}

function restoration(
  evidence: DismissalEvidence,
  restore: RestoreFacts,
  after: Extract<MemberObservation, { kind: 'present' }>
): { readonly needed: boolean; readonly missing: string[]; readonly incomplete: boolean } {
  const added = [
    ...restore.restoredRoleIds,
    ...(evidence.roleGate?.results ?? [])
      .filter((result) => result.status === 'added')
      .map((result) => result.roleId),
  ];
  const missing = added.filter((roleId) => !after.roleIds.includes(roleId));
  return {
    needed: hasRole(evidence.before, evidence.caseRoleId) || added.length > 0,
    missing,
    incomplete:
      missing.length > 0 ||
      restore.failureRecorded ||
      evidence.activeSnapshot === true ||
      (restore.status !== null && INCOMPLETE_RESTORE_STATUSES.has(restore.status)) ||
      (evidence.roleGate?.warnings.length ?? 0) > 0 ||
      (evidence.roleGate?.results ?? []).some((result) => result.status === 'failed'),
  };
}

/** Classifies from observed Discord state, never from a successful request alone. */
export function classifyDismissal(evidence: DismissalEvidence): DismissalClassification {
  const restore = readRestore(evidence.cases, evidence.startedAt);
  const detail = accessDetail(evidence, restore);
  const { before, after } = evidence;
  if (evidence.closeError !== null)
    return {
      outcome: 'failed',
      detail: {
        ...detail,
        error: evidence.closeError,
        case_role_present: hasRole(after, evidence.caseRoleId),
      },
    };
  // A case that could not be read back is not known to be open.
  if (evidence.cases.includes(null))
    return { outcome: 'unknown', detail: { ...detail, case_lookup_failed: true } };
  if (!casesClosed(evidence.cases)) return { outcome: 'failed', detail };
  if (before.kind === 'absent') return { outcome: 'departed', detail };
  if (after.kind === 'unavailable') return { outcome: 'unknown', detail };
  if (after.kind === 'absent')
    return { outcome: 'departed', detail: { ...detail, left_during_close: true } };
  if (hasRole(after, evidence.caseRoleId))
    return { outcome: 'failed', detail: { ...detail, case_role_present: true } };
  // Roles still held in a snapshot were not restored, whatever the restore record says.
  if (evidence.activeSnapshot === null)
    return { outcome: 'unknown', detail: { ...detail, snapshot_lookup_failed: true } };
  // A role gate that never ran cannot confirm the member-access role.
  if (evidence.roleGate === null)
    return { outcome: 'unknown', detail: { ...detail, role_gate_unconfirmed: true } };
  const restored = restoration(evidence, restore, after);
  if (restored.incomplete)
    return {
      outcome: 'partial',
      detail: {
        ...detail,
        missing_role_ids: restored.missing,
        snapshot_active: evidence.activeSnapshot,
        restore_failure_recorded: restore.failureRecorded,
        role_gate_warnings: evidence.roleGate.warnings.length,
      },
    };
  return { outcome: restored.needed ? 'access_restored' : 'already_unrestricted', detail };
}
