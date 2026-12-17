import { buildReportActions } from './reportApplicationTestHarness';
import {
  ButtonInteraction,
  ChannelType,
  Client,
  GuildMember,
  ModalSubmitInteraction,
  User,
} from 'discord.js';
import { ReportInteractionHandler } from '../../controllers/ReportInteractionHandler';
import { IConfigService } from '../../config/ConfigService';
import { ReportIntake, ReportIntakeStatus } from '../../repositories/types';
import { IReportIntakeService } from '../../services/ReportIntakeService';
import { ReportSubmissionService } from '../../services/ReportSubmissionService';
import { ISecurityActionService } from '../../services/SecurityActionService';
import { IThreadManager } from '../../services/ThreadManager';
import { buttonWithReplies, modalReplies } from '../fakes/interactionReplies';
import { memberIdentity, withModerationPermission } from '../fakes/moderationMocks';
import { adminReview } from '../fakes/reportIntakeAnalysis';

type TextInputValueReader = ModalSubmitInteraction['fields']['getTextInputValue'];

export const buildMember = (guildId: string, userId: string): GuildMember =>
  ({
    ...memberIdentity(guildId, userId),
    permissions: { has: jest.fn().mockReturnValue(false) },
  }) as unknown as GuildMember;

export const buildInteraction = (
  customId: string,
  guildId: string,
  user: User
): ButtonInteraction => {
  const interaction = buttonWithReplies({
    customId,
    guildId,
    channel:
      customId.startsWith('report_intake_confirm:') || customId.startsWith('report_intake_reject:')
        ? {
            id: 'thread-1',
            isThread: () => true,
            send: jest.fn().mockResolvedValue(undefined),
            setArchived: jest.fn().mockResolvedValue(undefined),
          }
        : { id: 'channel-1', type: ChannelType.GuildText },
    channelId:
      customId.startsWith('report_intake_confirm:') || customId.startsWith('report_intake_reject:')
        ? 'thread-1'
        : 'channel-1',
    message: {
      id: 'prompt-1',
      author: { id: 'bot-1' },
      components: [{ type: 1, components: [{ type: 2, customId, disabled: false }] }],
    },
    user,
  });
  return interaction as unknown as ButtonInteraction;
};

export const buildModalInteraction = (
  customId: string,
  guildId: string | null,
  user: User,
  getTextInputValue: TextInputValueReader
): ModalSubmitInteraction =>
  ({
    customId,
    guildId,
    user,
    fields: {
      getTextInputValue: jest.fn(getTextInputValue),
    },
    ...modalReplies(),
  }) as unknown as ModalSubmitInteraction;

export const buildReportIntake = (overrides: Partial<ReportIntake> = {}): ReportIntake => ({
  evidence_revision: 0,
  analysis_revision: 0,
  analysis_due_at: null,
  analysis_started_at: null,
  analysis_deadline_at: null,
  analysis_lease_until: null,
  analysis_lease_token: null,
  analysis_attempts: 0,
  analysis_failure_code: null,
  id: 'intake-1',
  server_id: 'guild-1',
  reporter_id: 'reporter-1',
  thread_id: 'report-thread-1',
  status: ReportIntakeStatus.COLLECTING_EVIDENCE,
  summary: null,
  confirmed_target_user_id: null,
  created_at: null,
  updated_at: null,
  closed_at: null,
  metadata: {
    last_confirmation_prompt_message_id: 'prompt-1',
    last_confirmation_prompt_token: 'prompt-token',
    last_confirmation_prompt_candidate_ids: ['user-1'],
  },
  ...overrides,
});

export const buildStaffReviewIntake = (): ReportIntake =>
  buildReportIntake({
    thread_id: 'thread-1',
    status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
    evidence_revision: 2,
    metadata: {
      admin_review_prompt_revision: 2,
      admin_review_prompt_message_id: 'prompt-1',
      analysis: {
        schemaVersion: 1,
        sources: {},
        requestReservations: [],
        outcome: adminReview('no_match'),
        coverage: null,
        handoff: {
          state: 'delivered',
          reason: 'no_match',
          attempts: 1,
          nextDueAt: null,
          receipt: 'sent',
          messageId: 'prompt-1',
          channelId: 'channel-1',
        },
      },
    },
  });

export const createReportIntakeService = (): jest.Mocked<IReportIntakeService> => ({
  beginConfirmedSubmission: jest.fn().mockResolvedValue(true),
  settleConfirmedSubmission: jest.fn().mockResolvedValue(true),
  publishSavedConfirmation: jest.fn(),
  openIntakeFromThread: jest.fn().mockResolvedValue(buildReportIntake()),
  findOpenIntakeForReporter: jest.fn().mockResolvedValue(null),
  findIntakeById: jest.fn().mockResolvedValue(
    buildReportIntake({
      status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
      thread_id: 'thread-1',
    })
  ),
  handleThreadMessage: jest.fn().mockResolvedValue(false),
  handleThreadMessageUpdate: jest.fn().mockResolvedValue(false),
  handleThreadMessageDelete: jest.fn().mockResolvedValue(false),
  confirmCandidate: jest.fn().mockResolvedValue({ confirmed: false, message: '' }),
  rejectCandidates: jest.fn().mockResolvedValue({ rejected: false, message: '' }),
  closeIntakeForThread: jest.fn().mockResolvedValue({ closed: false, message: '' }),
  recordAgentAnalysis: jest.fn().mockResolvedValue(false),
  markSubmitted: jest.fn().mockResolvedValue(true),
  markOpenFailed: jest.fn().mockResolvedValue(undefined),
});

export function setupReportInteractions() {
  let client: Client;
  let securityActionService: jest.Mocked<ISecurityActionService>;
  let configService: jest.Mocked<IConfigService>;
  let threadManager: jest.Mocked<IThreadManager>;

  beforeEach(() => {
    const member = buildMember('guild-1', 'user-1');
    client = {
      user: { id: 'bot-1' },
      guilds: {
        fetch: jest.fn().mockResolvedValue({
          members: {
            me: { permissions: { has: jest.fn().mockReturnValue(true) } },
            fetch: jest.fn().mockResolvedValue(member),
          },
        }),
      },
    } as unknown as Client;
    securityActionService = {
      handleUserReport: jest.fn().mockResolvedValue(true),
      handleConfirmedReportIntake: jest.fn().mockResolvedValue(true),
      hasConfirmedReportIntakeReceipt: jest.fn().mockResolvedValue(false),
      handleMessageReport: jest.fn().mockResolvedValue(true),
    } as unknown as jest.Mocked<ISecurityActionService>;
    configService = {
      getServerConfig: jest.fn().mockResolvedValue({ settings: {} }),
      getAdminChannel: jest.fn(),
    } as unknown as jest.Mocked<IConfigService>;
    threadManager = {
      retireReportConfirmationPrompts: jest.fn().mockResolvedValue(undefined),
      createReportIntakeThread: jest.fn().mockResolvedValue({
        id: 'report-thread-1',
        guildId: 'guild-1',
        url: 'https://discord.com/channels/report-thread-1',
      } as any),
      activateReportIntakeThread: jest.fn().mockResolvedValue(true),
    } as unknown as jest.Mocked<IThreadManager>;
  });

  const createHandler = (
    reportIntakeService?: jest.Mocked<IReportIntakeService>,
    showReportBan?: ConstructorParameters<typeof ReportInteractionHandler>[5]
  ): ReportInteractionHandler => {
    const reportSubmissionService = new ReportSubmissionService(
      configService,
      securityActionService
    );
    if (reportIntakeService) {
      const originalConfirm = reportIntakeService.confirmCandidate;
      reportIntakeService.confirmCandidate = jest.fn(async (input) => {
        const result = await originalConfirm(input);
        if (result.confirmed) {
          const intake = await reportIntakeService.findIntakeById(input.intakeId);
          if (intake) intake.confirmed_target_user_id = input.targetUserId;
        }
        return result;
      });
    }
    return new ReportInteractionHandler(
      client,
      reportSubmissionService,
      configService,
      threadManager,
      reportIntakeService,
      showReportBan,
      buildReportActions({
        client,
        configService,
        threadManager,
        securityActionService,
        reportIntakeService: reportIntakeService ?? createReportIntakeService(),
      })
    );
  };

  return {
    getContext: () => ({ client, securityActionService, configService, threadManager }),
    createHandler,
  };
}

export function mockReportModerator(client: Client) {
  const staffMember = withModerationPermission(buildMember('guild-1', 'staff-1'));
  (client.guilds.fetch as jest.Mock).mockResolvedValue({
    id: 'guild-1',
    members: { fetch: jest.fn().mockResolvedValue(staffMember) },
  });
}
