import { type ReportEvidenceSource, type ReportIdentityExtraction } from '@drasil/application';
import { type AdvertisingObservation, type AdvertisingPrompt } from '../advertising';
import { type ReportAttachmentMetadata } from '../../utils/reportAiSettings';
import type { WelcomeRecipient } from './welcome';

export type GPTPrimarySignal =
  | 'message_content'
  | 'account_age'
  | 'join_age'
  | 'username'
  | 'nickname'
  | 'server_context'
  | 'mixed'
  | 'none';

export interface GPTTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface GPTProfileAnalysis {
  advertising?: AdvertisingObservation;
  result: 'OK' | 'SUSPICIOUS';
  confidence: number;
  reasons: string[];
  reasonCodes: string[];
  primarySignal: GPTPrimarySignal;
  summary: string;
  model: string;
  promptVersion: string;
  isFallback: boolean;
  tokenUsage?: GPTTokenUsage;
  traceId?: string;
  spanId?: string;
}

export interface UserProfileData {
  serverId?: string; // Added optional serverId
  userId?: string; // Added optional userId
  username: string;
  discriminator?: string;
  nickname?: string;
  accountCreatedAt: Date;
  joinedServerAt: Date;
  recentMessages: string[];
  channelContext?: string[];
  isGuildOwner?: boolean;
  hasModerationPermissions?: boolean;
  moderationPermissions?: string[];
  pastDetectionCount?: number;
  pastFalsePositiveDetectionCount?: number;
  recentHighConfidenceDetectionCount?: number;
  // Add other relevant profile fields as needed
}

export interface VerificationThreadAnalysisData {
  serverId: string;
  userId: string;
  username: string;
  messages: string[];
  detectionReasons?: string[];
  detectionType?: string;
  flaggedMessage?: string;
  staffNotes?: string[];
  profileImageDescription?: string;
}

export interface VerificationThreadAnalysisResult {
  gptResult?: 'likely_legitimate' | 'needs_review' | 'likely_suspicious';
  gptSummary?: string;
  jevAnalysis?: import('../JevService').JevProfileAnalysis;
  result: 'likely_legitimate' | 'needs_review' | 'likely_suspicious';
  confidence: number;
  summary: string;
  reasonCodes: string[];
  legitimacySignals: string[];
  suspicionSignals: string[];
  recommendedNextQuestion?: string;
  recommendedAction: 'none' | 'ask_followup' | 'manual_review' | 'restrict';
  model: string;
  promptVersion: string;
  isFallback: boolean;
  tokenUsage?: GPTTokenUsage;
}

export interface ReportEvidenceAnalysisData {
  serverId?: string;
  targetUserId: string;
  reporterId: string;
  reportReason?: string;
  reportedMessageContent?: string;
  attachments?: ReportAttachmentMetadata[];
}

export interface ReportIntakeEvidenceExtractionData {
  serverId?: string;
  reporterId: string;
  reporterText?: string;
  attachments?: ReportAttachmentMetadata[];
}

export interface ReportAIAnalysis {
  gptResult?: 'low_risk' | 'needs_review' | 'likely_abusive';
  gptSummary?: string;
  jevAnalysis?: import('../JevService').JevProfileAnalysis;
  result: 'low_risk' | 'needs_review' | 'likely_abusive';
  confidence: number;
  summary: string;
  reasonCodes: string[];
  evidenceCategories: string[];
  concerns: string[];
  recommendedAction: 'none' | 'monitor' | 'open_case' | 'manual_review';
  analyzedImageCount: number;
  model: string;
  promptVersion: string;
  isFallback: boolean;
  tokenUsage?: GPTTokenUsage;
}

export interface ReportIntakeEvidenceExtraction {
  visibleNames: string[];
  visibleUsernames: string[];
  visibleUserIds: string[];
  visibleMessageLinks: string[];
  quotedMessageText: string[];
  platformHints: string[];
  abuseSignals: string[];
  uncertainty: string[];
  confidence: number;
  analyzedImageCount: number;
  model: string;
  promptVersion: string;
  isFallback: boolean;
  tokenUsage?: GPTTokenUsage;
}

export interface ProfileImageDescriptionData {
  username: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  bannerUrl?: string | null;
  avatarIsDefault?: boolean;
}

export interface ProfileImageDescription {
  summary: string;
  analyzedImageCount: number;
  model: string;
  promptVersion: string;
  isFallback: boolean;
  tokenUsage?: GPTTokenUsage;
}

/**
 * Interface for the GPT service that performs AI-powered analysis
 */
export interface IGPTService {
  extractWelcomeRecipient(imageUrls: readonly string[]): Promise<WelcomeRecipient | null>;
  extractReportIdentity(input: {
    sources: readonly ReportEvidenceSource[];
    signal: AbortSignal;
  }): Promise<ReportIdentityExtraction>;

  /**
   * Analyzes a user profile to determine if they are suspicious
   * @param userProfile Object containing user information
   * @returns Object with result, confidence and reasons
   */
  analyzeProfile(
    userProfile: UserProfileData,
    advertising?: AdvertisingPrompt
  ): Promise<GPTProfileAnalysis>;

  analyzeVerificationThreadResponses(
    analysisData: VerificationThreadAnalysisData
  ): Promise<VerificationThreadAnalysisResult>;

  analyzeReportEvidence(analysisData: ReportEvidenceAnalysisData): Promise<ReportAIAnalysis>;

  describeProfileImages(
    analysisData: ProfileImageDescriptionData
  ): Promise<ProfileImageDescription>;

  extractReportIntakeEvidence(
    analysisData: ReportIntakeEvidenceExtractionData
  ): Promise<ReportIntakeEvidenceExtraction>;
}
