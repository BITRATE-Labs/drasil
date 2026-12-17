import { type TrapCheckBinding } from '../trapCheck';
import { CaptchaChallengeStatus, VerificationEvent } from '../types';

export interface VerificationReleaseCompletion {
  id: string;
  // Only keys owned by this completion, merged with current metadata under the guard.
  metadata: VerificationEvent['metadata'];
  requiresCaseRoleReleaseClaim: boolean;
}

export interface TerminalActionCompletion {
  id: string;
  clearActiveModerationOperation?: boolean;
  // Only keys owned by this completion, merged with current metadata under the guard.
  metadata: VerificationEvent['metadata'];
  requiresTerminalActionClaim: boolean;
}

export interface CaptchaVerificationCompletionInput {
  trap?: TrapCheckBinding;
  releaseAttemptId?: string;
  id: string;
  serverId: string;
  userId: string;
  expectedCaseRevision: number;
  challengeId: string;
  generation: number;
  resolvedBy: string;
  resolvedAt: Date;
}

export interface CaptchaPresentationClaimInput {
  id: string;
  serverId: string;
  userId: string;
  challengeId: string;
  generation: number;
  expectedStatus: CaptchaChallengeStatus;
  requireDeliveryError?: boolean;
  attemptId: string;
}

export interface VerificationUpdateOptions {
  touchUpdatedAt?: boolean;
  /** Only for persisting a Discord ban or kick that has already succeeded. */
  allowQuarantineOverride?: boolean;
  deferReportBanEnforcement?: boolean;
  /** Only for rolling back a failed Discord action to an exact prior pending state. */
  preservePendingCaseState?: boolean;
  /** Requires an exact terminal-action claim before persisting a Discord side effect. */
  expectedQuarantineAttemptId?: string;
}

export interface VerificationMetadataPatchOptions {
  touchUpdatedAt?: boolean;
  expectedPendingThreadId?: string;
  expectedRepairState?: VerificationEvent['metadata'];
  /** Compare only the hold so a late alert receipt cannot overwrite a newer decision. */
  expectedTrapHold?: Record<string, unknown> | null;
  expectedCaseRevision?: number;
  expectedTrapRelease?: Record<string, unknown> | null;
  expectedTrapConfirmation?: Record<string, unknown> | null;
  expectedTrapPass?: { id: string; generation: number };
}
