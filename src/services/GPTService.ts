import { injectable, inject } from 'inversify';
import {
  type ReportEvidenceRef,
  type ReportEvidenceSource,
  type ReportIdentityExtraction,
} from '@drasil/application';
import OpenAI from 'openai';
import { type AdvertisingPrompt } from './advertising';
import type { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import type {
  IGPTService,
  UserProfileData,
  GPTProfileAnalysis,
  VerificationThreadAnalysisData,
  VerificationThreadAnalysisResult,
  ReportEvidenceAnalysisData,
  ReportAIAnalysis,
  ProfileImageDescriptionData,
  ProfileImageDescription,
  ReportIntakeEvidenceExtractionData,
  ReportIntakeEvidenceExtraction,
} from './gpt/contracts';
import type { GPTDependencies } from './gpt/dependencies';
import { analyzeProfile } from './gpt/profiles';
import { analyzeVerificationThreadResponses } from './gpt/threadAnalysis';
import { analyzeReportEvidence, extractReportIntakeEvidence } from './gpt/reportAnalysis';
import { type WelcomeRecipient, extractWelcomeRecipient } from './gpt/welcome';
import { describeProfileImages } from './gpt/images';
import { extractReportIdentity, extractReportIdentityFixture } from './gpt/identity';

/**
 * Implementation of the GPT service using OpenAI API
 */
@injectable()
export class GPTService implements IGPTService {
  private openai: OpenAI;
  private configService?: IConfigService;

  constructor(
    @inject(TYPES.OpenAI) openai?: OpenAI,
    @inject(TYPES.ConfigService) configService?: IConfigService
  ) {
    this.configService = configService;

    if (openai) {
      this.openai = openai;
    } else {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        console.error('No OpenAI API key found in environment variables');
      }

      // Initialize the OpenAI client with API key from environment variable
      this.openai = new OpenAI({
        apiKey,
      });

      // Never log API keys.
    }
  }

  private get dependencies(): GPTDependencies {
    return { openai: this.openai, configService: this.configService };
  }

  public analyzeProfile(
    userProfile: UserProfileData,
    advertising?: AdvertisingPrompt
  ): Promise<GPTProfileAnalysis> {
    return analyzeProfile(this.dependencies, userProfile, advertising);
  }

  public analyzeVerificationThreadResponses(
    analysisData: VerificationThreadAnalysisData
  ): Promise<VerificationThreadAnalysisResult> {
    return analyzeVerificationThreadResponses(this.dependencies, analysisData);
  }

  public analyzeReportEvidence(
    analysisData: ReportEvidenceAnalysisData
  ): Promise<ReportAIAnalysis> {
    return analyzeReportEvidence(this.dependencies, analysisData);
  }

  public extractWelcomeRecipient(imageUrls: readonly string[]): Promise<WelcomeRecipient | null> {
    return extractWelcomeRecipient(this.dependencies, imageUrls);
  }

  public describeProfileImages(
    analysisData: ProfileImageDescriptionData
  ): Promise<ProfileImageDescription> {
    return describeProfileImages(this.dependencies, analysisData);
  }

  public extractReportIdentity(input: {
    sources: readonly ReportEvidenceSource[];
    signal: AbortSignal;
  }): Promise<ReportIdentityExtraction> {
    return extractReportIdentity(this.dependencies, input);
  }

  public extractReportIdentityFixture(input: {
    ref: ReportEvidenceRef;
    png: Buffer;
    signal: AbortSignal;
  }): Promise<ReportIdentityExtraction> {
    return extractReportIdentityFixture(this.dependencies, input);
  }

  public extractReportIntakeEvidence(
    analysisData: ReportIntakeEvidenceExtractionData
  ): Promise<ReportIntakeEvidenceExtraction> {
    return extractReportIntakeEvidence(this.dependencies, analysisData);
  }
}

export {
  DEFAULT_GPT_MODERATION_MODEL,
  GPT_PROFILE_MODEL,
  GPT_PROFILE_PROMPT_VERSION,
  GPT_VERIFICATION_THREAD_PROMPT_VERSION,
  GPT_REPORT_TRIAGE_PROMPT_VERSION,
  GPT_REPORT_INTAKE_EXTRACTION_PROMPT_VERSION,
  GPT_PROFILE_IMAGE_PROMPT_VERSION,
  OPENAI_MODERATION_MODEL_ENV,
  getGptModerationModel,
} from './gpt/models';

export { type WelcomeRecipient } from './gpt/welcome';

export { REPORT_IDENTITY_MAX_SOURCES, REPORT_IDENTITY_TEXT_MAX_LENGTH } from './gpt/identity';

export {
  type GPTPrimarySignal,
  type GPTTokenUsage,
  type GPTProfileAnalysis,
  type UserProfileData,
  type VerificationThreadAnalysisData,
  type VerificationThreadAnalysisResult,
  type ReportEvidenceAnalysisData,
  type ReportIntakeEvidenceExtractionData,
  type ReportAIAnalysis,
  type ReportIntakeEvidenceExtraction,
  type ProfileImageDescriptionData,
  type ProfileImageDescription,
  type IGPTService,
} from './gpt/contracts';
