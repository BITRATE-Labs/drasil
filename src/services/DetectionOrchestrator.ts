import { withObservation, recordObservation } from '../observability/langfuse';
import { hashIdentifier } from '../observability/hash';
/**
 * DetectionOrchestrator: Orchestrates spam detection using both heuristic and GPT-based methods
 * - Calls HeuristicService first for quick, low-cost checks
 * - If borderline or user is new, calls GPTService for more sophisticated analysis
 * - Produces a final label: "OK" or "SUSPICIOUS"
 */
import { injectable, inject, optional } from 'inversify';
import {
  advertisingProfile,
  decidePitch,
  prepareAdvertising,
  separatePromotion,
  type AdvertisingSource,
  type AdvertisingTrace,
} from './advertising';
import { MESSAGE_CONTEXT_PREVIEW_MAX_LENGTH } from '../repositories/MessageContextRepository';
import { IHeuristicService } from './HeuristicService';
import { GPTProfileAnalysis, IGPTService, ReportAIAnalysis, UserProfileData } from './GPTService';
import { JevProfileAnalysis, JevService } from './JevService';
import { IDetectionEventsRepository } from '../repositories/DetectionEventsRepository';
import { IUserRepository } from '../repositories/UserRepository'; // Added
import { IServerRepository } from '../repositories/ServerRepository'; // Added
import { TYPES } from '../di/symbols';
import { meetsConfidenceLevel } from '../utils/confidence';
import { getConfidenceBucket } from '../utils/analyticsHelpers';
import { DetectionType } from '../repositories/types';
import {
  isDetectionEventExcludedFromAccounting,
  isDetectionEventMarkedFalsePositive,
  withDetectionTestingMetadata,
} from '../utils/detectionEventAccounting';
import {
  IProductAnalyticsService,
  NOOP_PRODUCT_ANALYTICS_SERVICE,
} from './ProductAnalyticsService';

export interface DetectionResult {
  advertising?: AdvertisingTrace;
  label: 'OK' | 'SUSPICIOUS';
  confidence: number;
  reasons: string[];
  triggerSource: DetectionType;
  triggerContent: string;
  messageAction?: DetectionMessageAction;
  profileData?: UserProfileData;
  detectionEventId?: string;
  gptAnalysis?: GPTProfileAnalysis;
  jevAnalysis?: JevProfileAnalysis;
  gptTriggerReasons?: DetectionGptTriggerReason[];
  reportAiAnalysis?: ReportAIAnalysis;
}

export interface DetectionMessageAction {
  readonly kind: 'delete_source_message' | 'review_only';
  readonly source: 'watchlist';
  readonly watchlistEntryId: string;
  readonly watchlistEntryLabel: string;
  readonly matchedTerm: string;
}

export type DetectionGptTriggerReason =
  'first_recent_messages' | 'new_account' | 'new_server_member' | 'borderline_score';

export interface DetectionMessageOptions {
  advertising?: AdvertisingSource;
  /** Requires profileData because GPT analysis is profile-context based. */
  forceGpt?: boolean;
}

/**
 * Interface for the DetectionOrchestrator service
 */
export interface IDetectionOrchestrator {
  /**
   * Detects if a message is suspicious using a combination of heuristic and GPT-based checks
   *
   * @param serverId The Discord server ID
   * @param userId The Discord user ID
   * @param content The message content
   * @param profileData User profile data for GPT analysis
   * @returns A DetectionResult with the final label and metadata
   */
  detectMessage(
    serverId: string,
    userId: string,
    content: string,
    profileData?: UserProfileData,
    options?: DetectionMessageOptions
  ): Promise<DetectionResult>;

  /**
   * Detects if a new server join is suspicious using GPT-based analysis
   *
   * @param serverId The Discord server ID
   * @param userId The Discord user ID
   * @param profileData User profile data for analysis
   * @returns A DetectionResult with the final label and metadata
   */
  detectNewJoin(
    serverId: string, // Added serverId
    userId: string, // Added userId
    profileData: UserProfileData
  ): Promise<DetectionResult>;
}

interface MessageScan {
  serverId: string;
  userId: string;
  content: string;
  profileData: UserProfileData | undefined;
  options: DetectionMessageOptions;
}

interface InitialScore {
  suspicionScore: number;
  reasons: string[];
  isNewAccount: boolean;
  isNewServerMember: boolean;
}

interface ProviderVerdict {
  gptAnalysis: GPTProfileAnalysis;
  jevAnalysis: JevProfileAnalysis | undefined;
  gptFlagged: boolean;
  jevFlagged: boolean;
}

/**
 * DetectionOrchestrator - Handles incoming events, deciding if they're spam
 */
@injectable()
export class DetectionOrchestrator implements IDetectionOrchestrator {
  private heuristicService: IHeuristicService;
  private gptService: IGPTService;
  private jevService?: JevService;
  private detectionEventsRepository: IDetectionEventsRepository;
  private userRepository: IUserRepository; // Added
  private serverRepository: IServerRepository; // Added
  private productAnalyticsService: IProductAnalyticsService;

  // Threshold to determine when to use GPT (0.3-0.7 is borderline)
  private readonly BORDERLINE_LOWER = 0.3;
  private readonly BORDERLINE_UPPER = 0.7;

  // How many days is considered a "new" account or server member
  private readonly NEW_ACCOUNT_THRESHOLD_DAYS = 7;
  private readonly NEW_SERVER_MEMBER_THRESHOLD_DAYS = 3;

  constructor(
    @inject(TYPES.HeuristicService) heuristicService: IHeuristicService,
    @inject(TYPES.GPTService) gptService: IGPTService,
    @inject(TYPES.DetectionEventsRepository) detectionEventsRepository: IDetectionEventsRepository,
    @inject(TYPES.UserRepository) userRepository: IUserRepository, // Added
    @inject(TYPES.ServerRepository) serverRepository: IServerRepository, // Added
    @inject(TYPES.ProductAnalyticsService)
    @optional()
    productAnalyticsService?: IProductAnalyticsService,
    @inject(TYPES.JevService) @optional() jevService?: JevService
  ) {
    this.heuristicService = heuristicService;
    this.gptService = gptService;
    this.jevService = jevService;
    this.detectionEventsRepository = detectionEventsRepository;
    this.userRepository = userRepository; // Added
    this.serverRepository = serverRepository; // Added
    this.productAnalyticsService = productAnalyticsService ?? NOOP_PRODUCT_ANALYTICS_SERVICE;
  }

  private captureSuspiciousDetection(
    serverId: string,
    userId: string,
    detectionResult: DetectionResult,
    gptAnalysis?: GPTProfileAnalysis,
    profileData?: UserProfileData
  ): void {
    void this.productAnalyticsService.captureUserEvent(
      serverId,
      userId,
      'detection flagged',
      {
        detection_type: detectionResult.triggerSource,
        confidence: detectionResult.confidence,
        confidence_bucket: getConfidenceBucket(detectionResult.confidence),
        reason_count: detectionResult.reasons.length,
        profile_context_available: profileData !== undefined,
        gpt_used: gptAnalysis !== undefined,
        gpt_result: gptAnalysis?.result,
        gpt_primary_signal: gptAnalysis?.primarySignal,
        gpt_reason_codes: gptAnalysis?.reasonCodes,
        gpt_is_fallback: gptAnalysis?.isFallback,
      },
      { detectionEventId: detectionResult.detectionEventId }
    );
  }

  /**
   * Ensures user and server entities exist in the database.
   * Necessary before creating a DetectionEvent due to foreign key constraints.
   */
  private async ensureEntitiesExist(
    serverId: string,
    userId: string,
    username?: string
  ): Promise<void> {
    try {
      // Ensure server exists
      await this.serverRepository.getOrCreateServer(serverId);
      // Ensure user exists
      await this.userRepository.getOrCreateUser(userId, username);
      // Note: ServerMember is handled by SecurityActionService later if needed
    } catch (error) {
      console.error('DetectionOrchestrator: Failed to ensure entities exist:', error);
      // Decide if we should throw or just log. Throwing might be safer.
      throw new Error('Failed to ensure prerequisite entities exist for detection event.');
    }
  }

  private async profileHistory(
    serverId: string,
    userId: string,
    profileData?: UserProfileData
  ): Promise<number> {
    const allServerEvents = await withObservation('collect-context', 'retriever', () =>
      this.detectionEventsRepository.findByServerAndUser(serverId, userId)
    );
    const countedEvents = allServerEvents.filter(
      (event) => !isDetectionEventExcludedFromAccounting(event)
    );
    const falsePositiveEvents = allServerEvents.filter((event) =>
      isDetectionEventMarkedFalsePositive(event)
    );
    const recentSuspiciousEvents = countedEvents.filter((event) =>
      meetsConfidenceLevel(event.confidence, 'High')
    );

    if (profileData) {
      profileData.pastDetectionCount = countedEvents.length;
      profileData.pastFalsePositiveDetectionCount = falsePositiveEvents.length;
      profileData.recentHighConfidenceDetectionCount = recentSuspiciousEvents.length;
    }
    return recentSuspiciousEvents.length;
  }

  private scoreMessage(
    { serverId, userId, profileData, content }: MessageScan,
    recentCount: number
  ): InitialScore {
    let suspicionScore = 0;
    let reasons: string[] = [];

    // If user has recent suspicious events, increase initial suspicion
    if (recentCount > 0) {
      suspicionScore += 0.4; // Start with 40% suspicion
      reasons.push('Recent suspicious activity');
    }

    // Run heuristic checks on the message content
    const heuristicResult = this.heuristicService.analyzeMessage(userId, content, serverId);

    if (heuristicResult.result === 'SUSPICIOUS') {
      suspicionScore += 0.5;
      reasons = [...reasons, ...heuristicResult.reasons];
    }
    const isNewAccount = profileData?.accountCreatedAt
      ? this.isNewAccount(profileData.accountCreatedAt)
      : false;

    const isNewServerMember = profileData?.joinedServerAt
      ? this.isNewServerMember(profileData.joinedServerAt)
      : false;

    if (isNewAccount) {
      suspicionScore += 0.2;
      reasons.push('New Discord account');
    }

    if (isNewServerMember) {
      suspicionScore += 0.1;
      reasons.push('Recently joined server');
    }
    // TODO: We update this inline here but don't update the database? Is this a problem?
    if (profileData) {
      profileData.recentMessages = [...profileData.recentMessages, content];
    }
    return { suspicionScore, reasons, isNewAccount, isNewServerMember };
  }

  private modelTriggers(
    { options, profileData }: MessageScan,
    { isNewAccount, isNewServerMember, suspicionScore }: InitialScore
  ): DetectionGptTriggerReason[] {
    const gptTriggerReasons: DetectionGptTriggerReason[] = [];
    if (options.forceGpt === true) {
      gptTriggerReasons.push('first_recent_messages');
    }
    if (isNewAccount) {
      gptTriggerReasons.push('new_account');
    }
    if (isNewServerMember) {
      gptTriggerReasons.push('new_server_member');
    }
    if (suspicionScore >= this.BORDERLINE_LOWER && suspicionScore <= this.BORDERLINE_UPPER) {
      gptTriggerReasons.push('borderline_score');
    }

    if (options.forceGpt === true && profileData === undefined) {
      console.warn('forceGpt requested without profileData; skipping GPT analysis.');
    }
    return gptTriggerReasons;
  }

  private combineMessageVerdicts(
    content: string,
    profileData: UserProfileData,
    score: InitialScore,
    gptTriggerReasons: DetectionGptTriggerReason[],
    { gptAnalysis, jevAnalysis, gptFlagged, jevFlagged }: ProviderVerdict
  ): DetectionResult {
    let { suspicionScore, reasons } = score;
    if (gptFlagged) {
      suspicionScore = Math.max(suspicionScore, gptAnalysis.confidence);
      reasons = [...reasons, ...gptAnalysis.reasons];
    } else if (!gptAnalysis.isFallback) {
      suspicionScore = Math.max(0, suspicionScore - 0.3);
      reasons.push('GPT analysis indicates user is likely legitimate');
    } else {
      reasons = [...reasons, ...gptAnalysis.reasons];
    }

    if (jevFlagged) {
      reasons.push('Suspicious profile or message context');
    }

    return {
      label: suspicionScore >= 0.5 || gptFlagged || jevFlagged ? 'SUSPICIOUS' : 'OK',
      confidence: Math.max(
        suspicionScore >= 0.5 ? this.toConfidence(suspicionScore) : 0,
        gptFlagged && suspicionScore < 0.5 ? gptAnalysis.confidence : 0,
        jevFlagged ? (jevAnalysis?.suspiciousProbability ?? 0) : 0
      ),
      reasons: reasons,
      triggerSource: DetectionType.SUSPICIOUS_CONTENT,
      triggerContent: content,
      profileData: profileData,
      gptAnalysis,
      jevAnalysis,
      gptTriggerReasons,
    };
  }

  private async evaluateAdvertising(
    { serverId, userId, content }: MessageScan,
    result: DetectionResult,
    scan: NonNullable<Awaited<ReturnType<typeof prepareAdvertising>>>,
    observation: NonNullable<ReturnType<typeof separatePromotion>['observation']>,
    fraud: boolean | undefined
  ): Promise<void> {
    result.advertising = await decidePitch(
      scan,
      observation,
      result.label === 'OK' ? 'clear' : fraud ? 'fraud' : 'other'
    );
    if (result.label === 'OK' && result.advertising.outcome === 'staff') {
      result.reasons = [result.advertising.reason];
      const review = await this.detectionEventsRepository.create({
        server_id: serverId,
        user_id: userId,
        detection_type: result.triggerSource,
        confidence: 0,
        reasons: result.reasons,
        message_id: scan.evidence[0].ref.id,
        channel_id: scan.evidence[0].ref.channelId,
        metadata: withDetectionTestingMetadata({
          advertising: result.advertising,
          advertising_review_only: true,
          excluded_from_accounting: true,
          content: content.trim().slice(0, MESSAGE_CONTEXT_PREVIEW_MAX_LENGTH),
        }),
      });
      result.detectionEventId = review.id;
    }
  }

  private async analyzeMessageProfile(
    input: MessageScan,
    profileData: UserProfileData,
    score: InitialScore,
    gptTriggerReasons: DetectionGptTriggerReason[]
  ): Promise<DetectionResult> {
    const { serverId, userId, options, content } = input;
    const scan = options.advertising
      ? await prepareAdvertising(options.advertising, serverId, userId, content)
      : undefined;
    const providerProfile = scan ? advertisingProfile(profileData, scan) : profileData;
    const [gptAnalysis, jevAnalysis] = await Promise.all([
      scan?.prompt
        ? this.gptService.analyzeProfile(providerProfile, scan.prompt)
        : this.gptService.analyzeProfile(providerProfile),
      scan?.prompt
        ? this.jevService?.analyzeProfile(providerProfile, {
            classifyCurrentPromotion: true,
          })
        : this.jevService?.analyzeProfile(providerProfile),
    ]);

    const { observation, fraud, gptFlagged, jevFlagged } = separatePromotion(
      scan,
      gptAnalysis,
      jevAnalysis
    );
    const result = this.combineMessageVerdicts(content, profileData, score, gptTriggerReasons, {
      gptAnalysis,
      jevAnalysis,
      gptFlagged,
      jevFlagged,
    });
    if (scan && observation)
      await this.evaluateAdvertising(input, result, scan, observation, fraud);
    return result;
  }

  private heuristicVerdict(
    { suspicionScore, reasons }: InitialScore,
    content: string
  ): DetectionResult {
    return {
      label: suspicionScore >= 0.5 ? 'SUSPICIOUS' : 'OK',
      confidence: this.toConfidence(suspicionScore),
      reasons: reasons,
      triggerSource: DetectionType.SUSPICIOUS_CONTENT,
      triggerContent: content,
    };
  }

  private async persistSuspicious(
    serverId: string,
    userId: string,
    result: DetectionResult,
    profileData: UserProfileData | undefined
  ): Promise<void> {
    const { gptAnalysis, jevAnalysis } = result;
    const createdEvent = await withObservation('persist-result', 'span', () =>
      this.detectionEventsRepository.create({
        server_id: serverId,
        user_id: userId,
        detection_type: result.triggerSource,
        confidence: result.confidence,
        reasons: result.reasons,
        detected_at: new Date(),
        metadata: withDetectionTestingMetadata({
          ...(result.triggerSource === DetectionType.NEW_ACCOUNT
            ? { join: true }
            : { content: result.triggerContent }),
          ...(result.advertising ? { advertising: result.advertising } : {}),
          ...(gptAnalysis ? { gpt: this.createGptMetadata(gptAnalysis) } : {}),
          ...(jevAnalysis ? { jev: this.createJevMetadata(jevAnalysis) } : {}),
        }),
      })
    );

    result.detectionEventId = createdEvent.id;
    this.captureSuspiciousDetection(serverId, userId, result, gptAnalysis, profileData);
  }

  private async recordVerdict(
    result: DetectionResult,
    heuristicScore: number,
    shouldUseGPT: boolean
  ): Promise<void> {
    const { gptAnalysis, jevAnalysis } = result;
    await withObservation('combine-verdicts', 'span', async (): Promise<void> => {
      recordObservation('span', {
        output: {
          verdict: result.label,
          confidence: result.confidence,
          heuristic_score: heuristicScore,
          gpt_verdict: gptAnalysis?.result,
          jev_verdict: jevAnalysis?.result,
          gpt_reason_codes: gptAnalysis?.reasonCodes,
          jev_reason_codes: jevAnalysis?.reasonCodes,
        },
      });
    });
    recordObservation('chain', {
      output: {
        verdict: result.label,
        confidence: result.confidence,
        detection_event_id: result.detectionEventId,
      },
      metadata: { model_eligible: shouldUseGPT },
    });
  }

  /**
   * Detects if a message is suspicious using a combination of heuristic and GPT-based checks
   *
   * @param serverId The Discord server ID
   * @param userId The Discord user ID
   * @param content The message content
   * @param profileData User profile data for GPT analysis
   * @returns A DetectionResult with the final label and metadata
   */
  public async detectMessage(
    serverId: string,
    userId: string,
    content: string,
    profileData?: UserProfileData, // Make optional to match caller
    options: DetectionMessageOptions = {}
  ): Promise<DetectionResult> {
    return withObservation(
      'automatic-detection',
      'chain',
      async (): Promise<DetectionResult> => {
        try {
          await this.ensureEntitiesExist(serverId, userId, profileData?.username); // Use optional chaining
          const recentCount = await this.profileHistory(serverId, userId, profileData);
          const input = { serverId, userId, profileData, content, options };
          const score = this.scoreMessage(input, recentCount);
          const gptTriggerReasons = this.modelTriggers(input, score);
          // Determine if we should use GPT
          // Use GPT if explicitly requested by the caller, if the user is new, or if the
          // suspicion score is borderline (not clearly OK or clearly SUSPICIOUS).
          const shouldUseGPT = gptTriggerReasons.length > 0 && profileData !== undefined;
          const result = shouldUseGPT
            ? await this.analyzeMessageProfile(input, profileData, score, gptTriggerReasons)
            : this.heuristicVerdict(score, content);
          if (result.label === 'SUSPICIOUS')
            await this.persistSuspicious(serverId, userId, result, profileData);
          await this.recordVerdict(result, score.suspicionScore, shouldUseGPT);
          return result;
        } catch (error) {
          console.error(
            `[DEBUG DetectionOrchestrator] detectMessage - ERROR for user ${userId}:`,
            error
          );
          throw error;
        }
      },
      { metadata: { guild_hash: hashIdentifier(serverId), user_hash: hashIdentifier(userId) } },
      undefined
    );
  }

  /**
   * Detects if a new server join is suspicious using GPT-based analysis
   *
   * @param serverId The Discord server ID
   * @param userId The Discord user ID
   * @param profileData User profile data for analysis
   * @returns A DetectionResult with the final label and metadata
   */
  public async detectNewJoin(
    serverId: string, // Added serverId
    userId: string, // Added userId
    profileData: UserProfileData
  ): Promise<DetectionResult> {
    return withObservation(
      'automatic-detection',
      'chain',
      async (): Promise<DetectionResult> => {
        try {
          await this.ensureEntitiesExist(serverId, userId, profileData.username); // Use params
          await this.profileHistory(serverId, userId, profileData);
          // Use the analyzeProfile method from the interface
          const [gptAnalysis, jevAnalysis] = await Promise.all([
            this.gptService.analyzeProfile(profileData),
            this.jevService?.analyzeProfile(profileData),
          ]);

          // Calculate suspicion score
          let suspicionScore = 0;
          let reasons: string[] = [...gptAnalysis.reasons];

          // Check if account is new
          const isNewAccount = this.isNewAccount(profileData.accountCreatedAt);
          if (isNewAccount) {
            suspicionScore += 0.4;
            reasons.push('New Discord account');
          }

          const heuristicScore = suspicionScore;
          // Use the GPT analysis result
          if (gptAnalysis.result === 'SUSPICIOUS') {
            suspicionScore += 0.7;
          }
          const jevFlagged = jevAnalysis?.result === 'SUSPICIOUS';
          if (jevFlagged) {
            reasons.push('Suspicious profile or message context');
          }

          // Assign initial result to a variable
          const initialResult: DetectionResult = {
            label: suspicionScore >= 0.5 || jevFlagged ? 'SUSPICIOUS' : 'OK',
            confidence: Math.max(
              suspicionScore >= 0.5 ? this.toConfidence(suspicionScore) : 0,
              jevFlagged ? (jevAnalysis.suspiciousProbability ?? 0) : 0
            ),
            reasons: reasons,
            triggerSource: DetectionType.NEW_ACCOUNT,
            triggerContent: 'Server Join',
            profileData: profileData,
            gptAnalysis,
            jevAnalysis,
          };

          if (initialResult.label === 'SUSPICIOUS')
            await this.persistSuspicious(serverId, userId, initialResult, profileData);
          await this.recordVerdict(initialResult, heuristicScore, true);
          return initialResult;
        } catch (error) {
          console.error(
            `[DEBUG DetectionOrchestrator] detectNewJoin - ERROR for user ${userId}:`,
            error
          );
          throw error;
        }
      },
      { metadata: { guild_hash: hashIdentifier(serverId), user_hash: hashIdentifier(userId) } },
      undefined
    );
  }

  /**
   * Determines if a Discord account is considered new
   *
   * @param accountCreatedAt Account creation date
   * @returns Boolean indicating if account is new
   */
  private isNewAccount(accountCreatedAt: Date | undefined): boolean {
    if (!accountCreatedAt) return false;

    const now = new Date();
    const diffInDays = Math.floor(
      (now.getTime() - accountCreatedAt.getTime()) / (1000 * 60 * 60 * 24)
    );
    return diffInDays <= this.NEW_ACCOUNT_THRESHOLD_DAYS;
  }

  private toConfidence(suspicionScore: number): number {
    return Math.min(1, Math.max(0, Math.abs(suspicionScore - 0.5) * 2));
  }

  /**
   * Determines if a server member is considered new
   *
   * @param joinedServerAt Date when user joined the server
   * @returns Boolean indicating if server member is new
   */
  private isNewServerMember(joinedServerAt: Date): boolean {
    const now = new Date();
    const diffInDays = Math.floor(
      (now.getTime() - joinedServerAt.getTime()) / (1000 * 60 * 60 * 24)
    );
    return diffInDays <= this.NEW_SERVER_MEMBER_THRESHOLD_DAYS;
  }

  private createGptMetadata(analysis: GPTProfileAnalysis): Record<string, unknown> {
    const metadata: Record<string, unknown> = {
      model: analysis.model,
      prompt_version: analysis.promptVersion,
      is_fallback: analysis.isFallback,
      result: analysis.result,
      confidence: analysis.confidence,
      reason_codes: analysis.reasonCodes,
      primary_signal: analysis.primarySignal,
      summary: analysis.summary,
    };

    if (analysis.tokenUsage) {
      metadata.token_usage = analysis.tokenUsage;
    }
    if (analysis.traceId) {
      metadata.trace_id = analysis.traceId;
    }
    if (analysis.spanId) {
      metadata.span_id = analysis.spanId;
    }

    return metadata;
  }

  private createJevMetadata(analysis: JevProfileAnalysis): Record<string, unknown> {
    return {
      model: analysis.model,
      result: analysis.result,
      suspicious_probability: analysis.suspiciousProbability,
      reason_codes: analysis.reasonCodes,
    };
  }
}
