import { Client, Guild, GuildMember, ThreadChannel, User } from 'discord.js';
import { ThreadManager } from '../../services/ThreadManager';
import { IConfigService } from '../../config/ConfigService';
import {
  InMemoryServerMemberRepository,
  InMemoryServerRepository,
  InMemoryUserRepository,
  InMemoryVerificationEventRepository,
} from '../fakes/inMemoryRepositories';
import { VerificationEvent, VerificationStatus } from '../../repositories/types';

export const buildMember = (
  guildId: string,
  userId: string,
  guildName = 'Test Guild',
  pending = false
): GuildMember =>
  ({
    id: userId,
    joinedAt: new Date(),
    pending,
    guild: { id: guildId, name: guildName } as Guild,
    user: {
      id: userId,
      username: 'test-user',
      tag: 'test-user#0001',
    } as User,
  }) as unknown as GuildMember;

export const extractComponentCustomIds = (components: unknown[]): string[] =>
  components.flatMap((row) =>
    ((row as { components?: unknown[] }).components ?? []).map(
      (component) =>
        (component as { data?: { custom_id?: string }; customId?: string }).data?.custom_id ??
        (component as { customId?: string }).customId ??
        ''
    )
  );

export const extractComponentLabels = (components: unknown[]): string[] =>
  components.flatMap((row) =>
    ((row as { components?: unknown[] }).components ?? []).map(
      (component) => (component as { data?: { label?: string } }).data?.label ?? ''
    )
  );

export const buildThread = (id = 'thread-1'): jest.Mocked<ThreadChannel> =>
  ({
    id,
    url: `https://discord.com/channels/${id}`,
    members: {
      add: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
      fetch: jest.fn().mockResolvedValue({ id: 'user-1' }),
    },
    send: jest.fn().mockResolvedValue({ id: 'message-1' }),
    setArchived: jest.fn().mockResolvedValue(undefined),
    setLocked: jest.fn().mockResolvedValue(undefined),
    setInvitable: jest.fn().mockResolvedValue(undefined),
    messages: {
      fetch: jest.fn().mockResolvedValue(new Map()),
    },
    isThread: jest.fn().mockReturnValue(true),
  }) as unknown as jest.Mocked<ThreadChannel>;

export function setupThreads() {
  let configService: IConfigService;
  let verificationEventRepository: InMemoryVerificationEventRepository;
  let userRepository: InMemoryUserRepository;
  let serverRepository: InMemoryServerRepository;
  let serverMemberRepository: InMemoryServerMemberRepository;

  type ThreadParentChannel = {
    id?: string;
    threads: {
      create: jest.Mock;
      fetch?: jest.Mock;
    };
    permissionsFor?: jest.Mock;
    fetch?: jest.Mock;
  };

  let channel: ThreadParentChannel;
  let thread: jest.Mocked<ThreadChannel>;

  const createManager = (client: Client = {} as Client): ThreadManager =>
    new ThreadManager(
      client,
      configService,
      verificationEventRepository,
      userRepository,
      serverRepository,
      serverMemberRepository
    );

  const createPendingEvent = (): Promise<VerificationEvent> =>
    verificationEventRepository.createFromDetection(
      null,
      'guild-1',
      'user-1',
      VerificationStatus.PENDING
    );

  async function pendingThread() {
    const manager = createManager();
    const member = buildMember('guild-1', 'user-1');
    const event = await createPendingEvent();
    return { manager, member, event };
  }

  async function pendingThreadWithFailedSend() {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    thread.send.mockRejectedValueOnce(new Error('Missing Send Messages permission'));
    return { errorSpy, ...(await pendingThread()) };
  }

  beforeEach(() => {
    thread = buildThread();

    channel = {
      id: 'verification-channel',
      threads: {
        create: jest.fn().mockResolvedValue(thread),
        fetch: jest.fn().mockResolvedValue(thread),
      },
    };

    configService = {
      getVerificationChannel: jest.fn().mockResolvedValue(channel),
      getAdminChannel: jest.fn().mockResolvedValue(channel),
      getServerConfig: jest.fn().mockResolvedValue({ settings: {} }),
    } as unknown as IConfigService;

    verificationEventRepository = new InMemoryVerificationEventRepository();
    userRepository = new InMemoryUserRepository();
    serverRepository = new InMemoryServerRepository();
    serverMemberRepository = new InMemoryServerMemberRepository();
  });

  return {
    getContext: () => ({
      configService,
      verificationEventRepository,
      userRepository,
      serverRepository,
      serverMemberRepository,
      channel,
      thread,
    }),
    createManager,
    createPendingEvent,
    pendingThread,
    pendingThreadWithFailedSend,
  };
}

export function setupThreadRecovery() {
  const { getContext, createManager, createPendingEvent } = setupThreads();
  const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const prompt = (
    customId = 'admin_actions:m:c:user-1:_:ver-1',
    content = 'Welcome <@user-1>'
  ) => ({
    id: 'saved-prompt',
    author: { id: 'bot-1', bot: true },
    content,
    components: [{ type: 1, components: [{ type: 2, customId }] }],
  });
  const manager = (): ThreadManager =>
    createManager({ user: { id: 'bot-1' } } as unknown as Client);
  const createCase = async (
    metadata: NonNullable<VerificationEvent['metadata']> = {}
  ): Promise<VerificationEvent> => {
    const { verificationEventRepository, thread } = getContext();

    const event = await createPendingEvent();
    const updated = await verificationEventRepository.update(event.id, {
      thread_id: thread.id,
      metadata,
    });
    if (!updated) throw new Error('Expected a case with a verification thread');
    return updated;
  };
  return { getContext, createManager, createPendingEvent, deferred, prompt, manager, createCase };
}
