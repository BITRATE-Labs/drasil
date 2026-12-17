import { type ExpectedCaseRevision } from '@drasil/application';
import {
  type TerminalActionCompletion,
  type VerificationReleaseCompletion,
} from '../../repositories/VerificationEventRepository';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import {
  CAPTCHA_FINALIZATION_ATTEMPT_PREFIX,
  REPORT_BAN_TERMINAL_ATTEMPT_PREFIX,
  isCaseRoleReleaseRecoveryAttempt,
  isCaptchaPresentationAttempt,
} from '../../utils/caseRoleRelease';
import { mergeCaseMetadata } from './verificationUpdates';

function ownsQuarantineAttempt(event: VerificationEvent, id: string, attemptId: string): boolean {
  return (
    event.id === id &&
    event.status === VerificationStatus.PENDING &&
    event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
    event.quarantine_attempt_id === attemptId
  );
}

function isPendingStandardCase(
  event: VerificationEvent,
  input: { id: string; serverId: string; userId: string }
): boolean {
  return (
    event.id === input.id &&
    event.server_id === input.serverId &&
    event.user_id === input.userId &&
    event.status === VerificationStatus.PENDING &&
    event.case_kind === CaseKind.STANDARD
  );
}

function isParkedAccount(event: VerificationEvent, id: string): boolean {
  return (
    event.id === id &&
    event.status === VerificationStatus.PENDING &&
    event.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
    event.attention_state === CaseAttentionState.PARKED
  );
}

function isExpiredRelease(event: VerificationEvent, staleBefore: Date): boolean {
  return (
    event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
    (event.attention_state === CaseAttentionState.PARKED ||
      event.attention_state === CaseAttentionState.REVIEW_REQUIRED) &&
    isCaseRoleReleaseRecoveryAttempt(event.quarantine_attempt_id) &&
    (event.quarantine_lease_renewed_at === null ||
      event.quarantine_lease_renewed_at === undefined ||
      event.quarantine_lease_renewed_at <= staleBefore)
  );
}

function canClaimCaptchaFinalization(
  event: VerificationEvent,
  attemptId: string,
  staleBefore: Date
): boolean {
  const available =
    event.containment_status !== CaseContainmentStatus.IN_PROGRESS &&
    event.quarantine_attempt_id === null;
  const staleCaptchaFinalization =
    event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
    event.quarantine_attempt_id?.startsWith(CAPTCHA_FINALIZATION_ATTEMPT_PREFIX) === true &&
    (!event.quarantine_lease_renewed_at ||
      event.quarantine_lease_renewed_at.getTime() <= staleBefore.getTime());
  const matchingCaptchaFinalization =
    event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
    event.quarantine_attempt_id === attemptId;
  return available || matchingCaptchaFinalization || staleCaptchaFinalization;
}

function captchaResolution(event: VerificationEvent) {
  const metadata =
    event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
      ? event.metadata
      : {};
  const resolution =
    metadata.captcha_resolution &&
    typeof metadata.captcha_resolution === 'object' &&
    !Array.isArray(metadata.captcha_resolution)
      ? metadata.captcha_resolution
      : {};
  return resolution;
}

export abstract class InMemoryVerificationClaims {
  protected readonly events: VerificationEvent[] = [];

  private claimAttempt(eventIndex: number, attemptId: string): VerificationEvent | null {
    if (eventIndex === -1) {
      return null;
    }
    const claimed = {
      ...this.events[eventIndex],
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: attemptId,
      quarantine_lease_renewed_at: new Date(),
      updated_at: new Date(),
    };
    this.events[eventIndex] = claimed;
    return { ...claimed };
  }

  async findExpiredCaseRoleReleases(staleBefore: Date): Promise<VerificationEvent[]> {
    return this.events
      .filter(
        (event) =>
          event.status === VerificationStatus.PENDING &&
          event.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
          (event.attention_state === CaseAttentionState.PARKED ||
            event.attention_state === CaseAttentionState.REVIEW_REQUIRED) &&
          event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
          isCaseRoleReleaseRecoveryAttempt(event.quarantine_attempt_id) &&
          (event.quarantine_lease_renewed_at === null ||
            event.quarantine_lease_renewed_at === undefined ||
            event.quarantine_lease_renewed_at <= staleBefore)
      )
      .map((event) => ({ ...event }));
  }

  async findExpiredQuarantineAttempts(staleBefore: Date): Promise<VerificationEvent[]> {
    return this.events
      .filter(
        (event) =>
          event.status === VerificationStatus.PENDING &&
          event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
          event.quarantine_attempt_id !== null &&
          event.quarantine_attempt_id !== undefined &&
          !event.quarantine_attempt_id.startsWith(REPORT_BAN_TERMINAL_ATTEMPT_PREFIX) &&
          (isCaptchaPresentationAttempt(event.quarantine_attempt_id) ||
            (event.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
              !isCaseRoleReleaseRecoveryAttempt(event.quarantine_attempt_id))) &&
          (event.quarantine_lease_renewed_at === null ||
            event.quarantine_lease_renewed_at === undefined ||
            event.quarantine_lease_renewed_at <= staleBefore)
      )
      .map((event) => ({ ...event }));
  }

  async markParkedContainmentIncomplete(
    id: string,
    metadata: VerificationEvent['metadata']
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        isParkedAccount(event, id) &&
        event.containment_status === CaseContainmentStatus.CONTAINED &&
        event.quarantine_attempt_id === null
    );
    if (eventIndex === -1) {
      return null;
    }
    const updated = {
      ...this.events[eventIndex],
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
      parked_at: null,
      parked_by: null,
      metadata: mergeCaseMetadata(this.events[eventIndex].metadata, metadata),
      updated_at: new Date(),
    };
    this.events[eventIndex] = updated;
    return { ...updated };
  }

  public async completeCaptchaVerification(input: {
    id: string;
    serverId: string;
    userId: string;
    expectedCaseRevision: number;
    challengeId: string;
    generation: number;
    resolvedBy: string;
    resolvedAt: Date;
  }): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        isPendingStandardCase(event, input) &&
        event.containment_status !== CaseContainmentStatus.IN_PROGRESS &&
        event.case_revision === input.expectedCaseRevision
    );
    const hasAnotherPendingCase = this.events.some(
      (event) =>
        event.id !== input.id &&
        event.server_id === input.serverId &&
        event.user_id === input.userId &&
        event.status === VerificationStatus.PENDING
    );
    if (eventIndex === -1 || hasAnotherPendingCase) {
      return null;
    }
    const event = this.events[eventIndex];
    const metadata =
      event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
        ? event.metadata
        : {};
    const completed: VerificationEvent = {
      ...event,
      status: VerificationStatus.VERIFIED,
      resolved_by: input.resolvedBy,
      resolved_at: input.resolvedAt,
      notes: 'Security check completed.',
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      quarantine_attempt_id: null,
      quarantine_lease_renewed_at: null,
      parked_at: null,
      parked_by: null,
      metadata: {
        ...metadata,
        captcha_resolution: {
          challenge_id: input.challengeId,
          generation: input.generation,
          resolved_at: input.resolvedAt.toISOString(),
        },
      },
      updated_at: new Date(),
    };
    this.events[eventIndex] = completed;
    return { ...completed };
  }

  public async claimCaptchaFinalization(
    input: {
      id: string;
      serverId: string;
      userId: string;
      expectedCaseRevision: number;
      challengeId: string;
      generation: number;
      resolvedBy: string;
      resolvedAt: Date;
    },
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex((event) => {
      const resolution = captchaResolution(event);

      return (
        event.id === input.id &&
        event.server_id === input.serverId &&
        event.user_id === input.userId &&
        event.status === VerificationStatus.VERIFIED &&
        event.resolved_by === input.resolvedBy &&
        event.case_revision === input.expectedCaseRevision &&
        resolution.challenge_id === input.challengeId &&
        resolution.generation === input.generation &&
        canClaimCaptchaFinalization(event, attemptId, staleBefore)
      );
    });

    return this.claimAttempt(eventIndex, attemptId);
  }

  public async releaseCaptchaFinalization(id: string, attemptId: string): Promise<boolean> {
    const eventIndex = this.events.findIndex(
      (event) =>
        event.id === id &&
        event.status === VerificationStatus.VERIFIED &&
        event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
        event.quarantine_attempt_id === attemptId
    );
    if (eventIndex === -1) {
      return false;
    }
    this.events[eventIndex] = {
      ...this.events[eventIndex],
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      quarantine_attempt_id: null,
      quarantine_lease_renewed_at: null,
      updated_at: new Date(),
    };
    return true;
  }

  async claimQuarantineAttempt(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        event.id === id &&
        event.server_id === serverId &&
        event.user_id === userId &&
        event.status === VerificationStatus.PENDING &&
        event.attention_state === CaseAttentionState.REVIEW_REQUIRED &&
        (event.containment_status !== CaseContainmentStatus.IN_PROGRESS ||
          event.quarantine_lease_renewed_at === null ||
          event.quarantine_lease_renewed_at === undefined ||
          event.quarantine_lease_renewed_at <= staleBefore)
    );
    if (eventIndex === -1) {
      return null;
    }

    const claimed = {
      ...this.events[eventIndex],
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: attemptId,
      quarantine_lease_renewed_at: new Date(),
      updated_at: new Date(),
    };
    this.events[eventIndex] = claimed;
    return { ...claimed };
  }

  async claimCaseRoleRelease(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        (event.id === id &&
          event.server_id === serverId &&
          event.user_id === userId &&
          event.status === VerificationStatus.PENDING &&
          event.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
          ((event.attention_state === CaseAttentionState.PARKED &&
            event.containment_status === CaseContainmentStatus.CONTAINED) ||
            (event.attention_state === CaseAttentionState.REVIEW_REQUIRED &&
              event.containment_status === CaseContainmentStatus.INCOMPLETE)) &&
          event.quarantine_attempt_id === null) ||
        isExpiredRelease(event, staleBefore)
    );

    return this.claimAttempt(eventIndex, attemptId);
  }

  async claimAccountQuarantineAttention(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        event.id === id &&
        event.server_id === serverId &&
        event.user_id === userId &&
        event.status === VerificationStatus.PENDING &&
        event.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
        (event.attention_state === CaseAttentionState.PARKED ||
          event.attention_state === CaseAttentionState.REVIEW_REQUIRED) &&
        (event.containment_status === CaseContainmentStatus.CONTAINED ||
          event.containment_status === CaseContainmentStatus.INCOMPLETE) &&
        event.quarantine_attempt_id === null
    );

    return this.claimAttempt(eventIndex, attemptId);
  }

  async claimTerminalActions(
    ids: readonly string[],
    serverId: string,
    userId: string,
    attemptId: string,
    _reportBanAttempt?: { operationId: string; attemptToken: string },
    expectedCase?: ExpectedCaseRevision
  ): Promise<VerificationEvent[] | null> {
    if (expectedCase && !ids.includes(expectedCase.caseId)) return null;
    const eventIndexes = ids.map((id) =>
      this.events.findIndex(
        (event) =>
          event.id === id &&
          (expectedCase?.caseId !== id || event.case_revision === expectedCase.revision) &&
          event.server_id === serverId &&
          event.user_id === userId &&
          event.status === VerificationStatus.PENDING &&
          event.containment_status !== CaseContainmentStatus.IN_PROGRESS &&
          event.quarantine_attempt_id === null
      )
    );
    if (eventIndexes.length === 0 || eventIndexes.some((eventIndex) => eventIndex === -1)) {
      return null;
    }
    const claimedAt = new Date();
    return eventIndexes.map((eventIndex) => {
      const claimed = {
        ...this.events[eventIndex],
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
        quarantine_lease_renewed_at: claimedAt,
        updated_at: claimedAt,
      };
      this.events[eventIndex] = claimed;
      return { ...claimed };
    });
  }

  async completeTerminalActions(
    completions: readonly TerminalActionCompletion[],
    attemptId: string | null,
    status: VerificationStatus.BANNED | VerificationStatus.KICKED,
    resolvedBy: string,
    resolvedAt: Date,
    notes: string
  ): Promise<VerificationEvent[] | null> {
    const eventIndexes = completions.map((completion) =>
      this.events.findIndex(
        (event) =>
          event.id === completion.id &&
          event.status === VerificationStatus.PENDING &&
          (completion.requiresTerminalActionClaim
            ? attemptId !== null &&
              event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
              event.quarantine_attempt_id === attemptId
            : event.containment_status !== CaseContainmentStatus.IN_PROGRESS)
      )
    );
    if (eventIndexes.some((eventIndex) => eventIndex === -1)) {
      return null;
    }
    const completedAt = new Date();
    return eventIndexes.map((eventIndex, index) => {
      const completed: VerificationEvent = {
        ...this.events[eventIndex],
        status,
        resolved_by: resolvedBy,
        resolved_at: resolvedAt,
        notes,
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        quarantine_attempt_id: null,
        quarantine_lease_renewed_at: null,
        parked_at: null,
        parked_by: null,
        metadata: mergeCaseMetadata(
          this.events[eventIndex].metadata,
          completions[index].metadata,
          completions[index].clearActiveModerationOperation
        ),
        updated_at: completedAt,
      };
      this.events[eventIndex] = completed;
      return { ...completed };
    });
  }

  private finishVerificationRelease(
    eventIndex: number,
    resolvedBy: string,
    resolvedAt: Date,
    metadata: VerificationEvent['metadata']
  ): VerificationEvent {
    const completed: VerificationEvent = {
      ...this.events[eventIndex],
      status: VerificationStatus.VERIFIED,
      resolved_by: resolvedBy,
      resolved_at: resolvedAt,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      quarantine_attempt_id: null,
      quarantine_lease_renewed_at: null,
      parked_at: null,
      parked_by: null,
      metadata: mergeCaseMetadata(this.events[eventIndex].metadata, metadata),
      updated_at: new Date(),
    };
    this.events[eventIndex] = completed;
    return { ...completed };
  }

  async completeCaseRoleRelease(
    id: string,
    attemptId: string,
    resolvedBy: string,
    resolvedAt: Date,
    metadata: VerificationEvent['metadata']
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        isParkedAccount(event, id) &&
        event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
        event.quarantine_attempt_id === attemptId
    );
    if (eventIndex === -1) {
      return null;
    }

    return this.finishVerificationRelease(eventIndex, resolvedBy, resolvedAt, metadata);
  }

  async completeVerificationRelease(
    completions: readonly VerificationReleaseCompletion[],
    attemptId: string,
    resolvedBy: string,
    resolvedAt: Date
  ): Promise<VerificationEvent[] | null> {
    const eventIndexes = completions.map((completion) =>
      this.events.findIndex(
        (event) =>
          event.id === completion.id &&
          event.status === VerificationStatus.PENDING &&
          (completion.requiresCaseRoleReleaseClaim
            ? event.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
              event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
              event.quarantine_attempt_id === attemptId
            : event.containment_status !== CaseContainmentStatus.IN_PROGRESS)
      )
    );
    if (eventIndexes.some((eventIndex) => eventIndex === -1)) {
      return null;
    }

    const completedEvents = completions.map((completion, completionIndex) => {
      const eventIndex = eventIndexes[completionIndex];
      return this.finishVerificationRelease(
        eventIndex,
        resolvedBy,
        resolvedAt,
        completion.metadata
      );
    });
    return completedEvents;
  }

  async rollbackCaseRoleRelease(id: string, attemptId: string): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        event.id === id &&
        event.status === VerificationStatus.PENDING &&
        event.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
        event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
        event.quarantine_attempt_id === attemptId
    );
    if (eventIndex === -1) {
      return null;
    }

    const rolledBack = {
      ...this.events[eventIndex],
      containment_status:
        this.events[eventIndex].attention_state === CaseAttentionState.PARKED
          ? CaseContainmentStatus.CONTAINED
          : CaseContainmentStatus.INCOMPLETE,
      quarantine_attempt_id: null,
      quarantine_lease_renewed_at: null,
      updated_at: new Date(),
    };
    this.events[eventIndex] = rolledBack;
    return { ...rolledBack };
  }

  private patchOwnedQuarantineAttempt(
    id: string,
    attemptId: string,
    patch: () => Partial<VerificationEvent>
  ): boolean {
    const eventIndex = this.events.findIndex((event) =>
      ownsQuarantineAttempt(event, id, attemptId)
    );
    if (eventIndex === -1) {
      return false;
    }
    this.events[eventIndex] = {
      ...this.events[eventIndex],
      ...patch(),
    };
    return true;
  }

  async renewQuarantineAttempt(id: string, attemptId: string): Promise<boolean> {
    return this.patchOwnedQuarantineAttempt(id, attemptId, () => ({
      quarantine_lease_renewed_at: new Date(),
    }));
  }

  async recordQuarantineCaseRole(id: string, attemptId: string, roleId: string): Promise<boolean> {
    return this.patchOwnedQuarantineAttempt(id, attemptId, () => ({
      quarantine_case_role_id: roleId,
      quarantine_lease_renewed_at: new Date(),
      updated_at: new Date(),
    }));
  }

  async recoverExpiredQuarantineAttempt(
    id: string,
    attemptId: string,
    staleBefore: Date,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        ownsQuarantineAttempt(event, id, attemptId) &&
        !attemptId.startsWith(REPORT_BAN_TERMINAL_ATTEMPT_PREFIX) &&
        (event.quarantine_lease_renewed_at === null ||
          event.quarantine_lease_renewed_at === undefined ||
          event.quarantine_lease_renewed_at <= staleBefore)
    );

    return this.finishQuarantineAttempt(eventIndex, data);
  }

  async updateQuarantineAttempt(
    id: string,
    attemptId: string,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex((event) =>
      ownsQuarantineAttempt(event, id, attemptId)
    );

    return this.finishQuarantineAttempt(eventIndex, data);
  }

  private finishQuarantineAttempt(
    eventIndex: number,
    data: Partial<VerificationEvent>
  ): VerificationEvent | null {
    if (eventIndex === -1) {
      return null;
    }
    const updated = {
      ...this.events[eventIndex],
      ...data,
      metadata:
        data.metadata === undefined
          ? this.events[eventIndex].metadata
          : mergeCaseMetadata(this.events[eventIndex].metadata, data.metadata),
      quarantine_attempt_id: null,
      quarantine_lease_renewed_at: null,
      updated_at: new Date(),
    };
    this.events[eventIndex] = updated;
    return { ...updated };
  }

  async claimCaptchaPresentation(
    input: import('../../repositories/VerificationEventRepository').CaptchaPresentationClaimInput
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        isPendingStandardCase(event, input) &&
        (event.containment_status !== CaseContainmentStatus.IN_PROGRESS ||
          event.quarantine_attempt_id === input.attemptId)
    );

    return this.claimAttempt(eventIndex, input.attemptId);
  }
}
