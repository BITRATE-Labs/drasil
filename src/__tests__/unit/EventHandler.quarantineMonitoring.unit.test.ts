import { PermissionsBitField } from 'discord.js';
import { ActiveAccountQuarantineCache } from '../../services/ActiveAccountQuarantineCache';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildHandler,
  buildMessage,
  buildQuarantineConfigService,
  buildCleanMessageDetection,
} from './eventHandlerTestHarness';

describe('EventHandler (unit)', () => {
  it('does not query active cases when account quarantine is disabled in the config cache', async () => {
    const moderationQueueService = {
      recordQuarantineBreachAttention: jest.fn().mockResolvedValue(undefined),
    };
    const verificationEventRepository = {
      findPendingByServer: jest.fn().mockResolvedValue([]),
      findActiveByUserAndServer: jest.fn(),
    };
    const handler = buildHandler({ moderationQueueService, verificationEventRepository });

    await (handler as any).recordParkedQuarantineBreach(buildMessage(new PermissionsBitField()));

    expect(verificationEventRepository.findActiveByUserAndServer).not.toHaveBeenCalled();
  });

  it('does not query active cases for an uncached member without the configured case role', async () => {
    const verificationEventRepository = {
      findPendingByServer: jest.fn().mockResolvedValue([]),
      findActiveByUserAndServer: jest.fn(),
    };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      verificationEventRepository,
    });

    await (handler as any).recordParkedQuarantineBreach(buildMessage(new PermissionsBitField()));

    expect(verificationEventRepository.findPendingByServer).toHaveBeenCalledWith('guild-1');
    expect(verificationEventRepository.findActiveByUserAndServer).not.toHaveBeenCalled();
  });

  it('immediately monitors a newly active quarantine after a cached negative lookup', async () => {
    const activeQuarantineCache = new ActiveAccountQuarantineCache();
    let activeCase: any = null;
    const moderationQueueService = {
      recordQuarantineBreachAttention: jest
        .fn()
        .mockResolvedValue({ delivered: true, created: true }),
    };
    const verificationEventRepository = {
      findPendingByServer: jest.fn().mockResolvedValue([]),
      findActiveByUserAndServer: jest.fn().mockImplementation(async () => activeCase),
    };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      moderationQueueService,
      verificationEventRepository,
      activeQuarantineCache,
    });
    const message = buildMessage(new PermissionsBitField());

    await (handler as any).recordParkedQuarantineBreach(message);
    expect(verificationEventRepository.findActiveByUserAndServer).not.toHaveBeenCalled();

    activeCase = {
      id: 'verification-newly-incomplete',
      status: VerificationStatus.PENDING,
      user_id: 'user-1',
      server_id: 'guild-1',
      thread_id: 'recovery-thread',
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
      quarantine_attempt_id: null,
      metadata: {},
    };
    activeQuarantineCache.noteActive('guild-1', 'user-1');

    await (handler as any).recordParkedQuarantineBreach(message);

    expect(verificationEventRepository.findPendingByServer).toHaveBeenCalledTimes(1);
    expect(verificationEventRepository.findActiveByUserAndServer).toHaveBeenCalled();
    expect(moderationQueueService.recordQuarantineBreachAttention).toHaveBeenCalled();
  });

  it('checks an uncached member who still has the configured case role', async () => {
    const verificationEventRepository = {
      findPendingByServer: jest.fn().mockResolvedValue([]),
      findActiveByUserAndServer: jest.fn().mockResolvedValue(null),
    };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      verificationEventRepository,
    });
    const message = buildMessage(new PermissionsBitField()) as any;
    message.member.roles.cache.set('case-role-1', { id: 'case-role-1' });

    await (handler as any).recordParkedQuarantineBreach(message);

    expect(verificationEventRepository.findActiveByUserAndServer).toHaveBeenCalledWith(
      'user-1',
      'guild-1'
    );
  });

  it('continues monitoring an existing parked case after new quarantine entry is disabled', async () => {
    const activeCase = {
      id: 'verification-1',
      status: VerificationStatus.PENDING,
      user_id: 'user-1',
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      quarantine_attempt_id: null,
      thread_id: 'recovery-thread',
    };
    const moderationQueueService = {
      recordQuarantineBreachAttention: jest.fn().mockResolvedValue(undefined),
    };
    const verificationEventRepository = {
      findPendingByServer: jest.fn().mockResolvedValue([activeCase]),
      findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
    };
    const handler = buildHandler({ moderationQueueService, verificationEventRepository });
    const message = buildMessage(new PermissionsBitField());

    await (handler as any).recordParkedQuarantineBreach(message);

    expect(verificationEventRepository.findPendingByServer).toHaveBeenCalledWith('guild-1');
    expect(moderationQueueService.recordQuarantineBreachAttention).toHaveBeenCalledWith(
      activeCase,
      message
    );
  });

  it.each([
    {
      name: 'channel',
      settings: { case_role_lockdown_allowed_channel_ids: ['111111111111111111'] },
      channelId: '111111111111111111',
      channel: { isThread: (): boolean => false, parentId: '333333333333333333' },
    },
    {
      name: 'parent channel',
      settings: { case_role_lockdown_allowed_channel_ids: ['222222222222222222'] },
      channelId: '444444444444444444',
      channel: {
        isThread: (): boolean => true,
        parentId: '222222222222222222',
        parent: { parentId: '333333333333333333' },
      },
    },
    {
      name: 'category',
      settings: { case_role_lockdown_allowed_category_ids: ['333333333333333333'] },
      channelId: '111111111111111111',
      channel: { isThread: (): boolean => false, parentId: '333333333333333333' },
    },
  ])('does not report messages in an allowed lockdown $name as breaches', async (surface) => {
    const moderationQueueService = {
      recordQuarantineBreachAttention: jest.fn().mockResolvedValue(undefined),
    };
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn(),
    };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(surface.settings),
      moderationQueueService,
      verificationEventRepository,
    });
    const message = buildMessage(new PermissionsBitField()) as any;
    message.channelId = surface.channelId;
    message.channel = surface.channel;

    await (handler as any).recordParkedQuarantineBreach(message);

    expect(verificationEventRepository.findActiveByUserAndServer).not.toHaveBeenCalled();
    expect(moderationQueueService.recordQuarantineBreachAttention).not.toHaveBeenCalled();
  });

  it('routes a parked compromised-account message to moderator attention even if the case role is missing', async () => {
    const activeCase = {
      id: 'verification-1',
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      quarantine_attempt_id: null,
    };
    const moderationQueueService = {
      recordQuarantineBreachAttention: jest.fn().mockResolvedValue(undefined),
    };
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
    };
    const detectionOrchestrator = buildCleanMessageDetection();
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      moderationQueueService,
      verificationEventRepository,
      detectionOrchestrator,
    });
    const message = buildMessage(new PermissionsBitField());

    await (handler as any).handleMessage(message);

    expect(verificationEventRepository.findActiveByUserAndServer).toHaveBeenCalledWith(
      'user-1',
      'guild-1'
    );
    expect(moderationQueueService.recordQuarantineBreachAttention).toHaveBeenCalledWith(
      activeCase,
      message
    );
    expect(detectionOrchestrator.detectMessage).toHaveBeenCalled();
  });
});
