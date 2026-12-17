import { CaseAttentionState, CaseKind, VerificationStatus } from '../../repositories/types';

export interface AdminActionRowOptions {
  readonly guildId?: string;
  readonly verificationEventId?: string;
  readonly verificationStatus?: VerificationStatus;
  readonly includeBanAction?: boolean;
  readonly caseMembershipState?: CaseMembershipState;
  readonly caseAttentionState?: CaseAttentionState;
  readonly caseKind?: CaseKind;
}

export type CaseMembershipState = 'in_server' | 'left_or_removed';

export type ObservedActionKind = 'alert' | 'report';

export interface ObservedActionRowOptions extends Pick<AdminActionRowOptions, 'includeBanAction'> {
  actioned?: boolean;
  closeResponse?: boolean;
  kind?: ObservedActionKind;
}

export interface ThreadAnalysisMetadata {
  analyzedMessageIds?: unknown;
  latestAnalysis?: {
    gptResult?: 'likely_legitimate' | 'needs_review' | 'likely_suspicious';
    gptSummary?: string;
    jevAnalysis?: import('../JevService').JevProfileAnalysis;
    result: 'likely_legitimate' | 'needs_review' | 'likely_suspicious';
    confidence: number;
    summary: string;
    reasonCodes?: string[];
    legitimacySignals?: string[];
    suspicionSignals?: string[];
    recommendedNextQuestion?: string;
    recommendedAction?: 'none' | 'ask_followup' | 'manual_review' | 'restrict';
    isFallback: boolean;
    analyzedMessageCount: number;
  };
}

export interface VerificationResolutionPresentation {
  title: string;
  fieldValue: string;
}

export interface PendingMembershipPresentation {
  title: string;
  description: string;
  fieldValue: string;
}
