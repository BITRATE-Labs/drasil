import { setLocalGuildScope } from '../../localGuildScope';
import { EventEmitter } from 'node:events';
import { WebSocketShardEvents } from '@discordjs/ws';
import { ReportCandidateService } from '../../services/ReportCandidateService';
import { ReportMemberDirectory } from '../../services/ReportMemberDirectory';
import { Client, Partials, Status, WebSocketShard, Events, Guild, MessageFlags } from 'discord.js';
import { buildHandler } from './eventHandlerTestHarness';

describe('EventHandler (unit)', () => {
  it.each(['GUILD_MEMBER_UPDATE', 'GUILD_MEMBER_REMOVE'])(
    'invalidates complete and loading directory generations for uncached SDK %s dispatches',
    async (event) => {
      const client = new Client({ intents: [], partials: [Partials.Message] });
      const gateway = new EventEmitter();
      // Exercise the installed SDK dispatch handler, including raw-before-action routing.
      Reflect.set(client.ws, '_ws', gateway);
      Reflect.get(client.ws, 'attachEvents').call(client.ws);
      Reflect.set(client.ws, 'status', Status.Ready);
      const shard = Reflect.construct(WebSocketShard, [client.ws, 0]);
      shard.status = Status.Ready;
      client.ws.shards.set(0, shard);
      const guild: Guild = Reflect.get(client.guilds, '_add').call(client.guilds, {
        id: '333333333333333333',
        name: 'Test',
        unavailable: false,
      });
      const first = {
        user: {
          id: '111111111111111111',
          username: 'first',
          discriminator: '0',
          avatar: null,
          global_name: null,
          public_flags: 0,
        },
        roles: [],
        nick: 'Target',
      };
      const second = {
        user: {
          id: '222222222222222222',
          username: 'second',
          discriminator: '0',
          avatar: null,
          global_name: null,
          public_flags: 0,
        },
        roles: [],
        nick: 'Other',
      };
      let listed = [first, second];
      const rest = jest
        .spyOn(client.rest, 'get')
        .mockImplementation(async (route) => (route.endsWith('/members') ? listed : first));
      const directory = new ReportMemberDirectory();
      await buildHandler({ client, reportMemberDirectory: directory }).setupEventHandlers();
      const available = jest.fn();
      const update = jest.fn();
      const removal = jest.fn();
      client.on(Events.GuildMemberAvailable, available);
      client.on(Events.GuildMemberUpdate, update);
      client.on(Events.GuildMemberRemove, removal);
      const signal = new AbortController().signal;
      const snapshot = await directory.snapshot(guild, signal);
      expect(snapshot.coverage.kind).toBe('complete');
      expect(guild.members.cache.size).toBe(0);
      const dispatch = (): void => {
        gateway.emit(WebSocketShardEvents.Dispatch, {
          shardId: 0,
          data: { op: 0, s: 1, t: event, d: { ...second, nick: 'Target', guild_id: guild.id } },
        });
      };
      listed = event === 'GUILD_MEMBER_UPDATE' ? [first, { ...second, nick: 'Target' }] : [first];
      dispatch();
      expect(update).not.toHaveBeenCalled();
      expect(removal).not.toHaveBeenCalled();
      expect(available).toHaveBeenCalledTimes(event === 'GUILD_MEMBER_UPDATE' ? 1 : 0);
      const refreshed = await directory.snapshot(guild, signal);
      expect(refreshed.coverage).not.toBe(snapshot.coverage);
      expect(refreshed.members).toHaveLength(listed.length);
      if (event === 'GUILD_MEMBER_UPDATE') {
        const outcome = await new ReportCandidateService(directory).resolveIdentity({
          guild,
          reporterId: 'reporter',
          signal,
          subjects: [
            {
              subjectId: 'target',
              role: 'target',
              readability: 'clear',
              sourceRefs: [],
              userIds: [],
              usernames: [],
              displayNames: ['Target'],
              messageLinks: [],
              uncertainty: [],
            },
          ],
        });
        expect(outcome).toMatchObject({ kind: 'admin_review', reason: 'ambiguous' });
      }
      directory.invalidate(guild.id);
      guild.members.cache.clear();
      const resolvePage = jest.fn();
      rest.mockReturnValueOnce(new Promise(resolvePage));
      const loading = directory.snapshot(guild, signal);
      dispatch();
      expect((await loading).coverage).toMatchObject({ kind: 'partial', reason: 'interrupted' });
      resolvePage.mock.calls[0][0](listed);
      await Promise.resolve();
      await Promise.resolve();
      expect((await directory.snapshot(guild, signal)).coverage.kind).toBe('complete');
    }
  );

  it('scopes raw member invalidation and ignores unrelated or malformed packets', async () => {
    const client = { on: jest.fn(), user: { id: 'bot' } };
    const directory = { snapshot: jest.fn(), invalidate: jest.fn() };
    await buildHandler({ client, reportMemberDirectory: directory }).setupEventHandlers();
    const raw = client.on.mock.calls.find(([event]) => event === Events.Raw)![1];
    for (const packet of [
      null,
      {},
      { t: 'MESSAGE_CREATE', d: { guild_id: 'other' } },
      { t: 'GUILD_MEMBER_UPDATE', d: null },
      { t: 'GUILD_MEMBER_REMOVE', d: { guild_id: 123 } },
    ])
      raw(packet);
    expect(directory.invalidate).not.toHaveBeenCalled();
    for (const t of ['GUILD_MEMBER_ADD', 'GUILD_MEMBER_UPDATE', 'GUILD_MEMBER_REMOVE'])
      raw({ t, d: { guild_id: 'guild-1' } });
    expect(directory.invalidate.mock.calls).toEqual([['guild-1'], ['guild-1'], ['guild-1']]);
  });

  it('invalidates report directories on identity and gateway events', async () => {
    const client = { on: jest.fn(), user: { id: 'bot' } };
    const directory = { snapshot: jest.fn(), invalidate: jest.fn() };
    await buildHandler({ client, reportMemberDirectory: directory }).setupEventHandlers();
    for (const event of [
      Events.UserUpdate,
      Events.ShardDisconnect,
      Events.ShardReconnecting,
      Events.Invalidated,
    ]) {
      await client.on.mock.calls.find(([name]) => name === event)![1]();
      expect(directory.invalidate).toHaveBeenLastCalledWith();
    }
    await client.on.mock.calls.find(([name]) => name === Events.GuildUnavailable)![1]({
      id: 'guild-1',
    });
    expect(directory.invalidate).toHaveBeenLastCalledWith('guild-1');
    const member = {
      guild: { id: 'guild-1' },
      user: { bot: true },
      partial: true,
      permissions: { any: jest.fn().mockReturnValue(true) },
    };
    for (const event of [
      Events.GuildMemberAdd,
      Events.GuildMemberRemove,
      Events.GuildMemberUpdate,
    ]) {
      directory.invalidate.mockClear();
      await client.on.mock.calls.find(([name]) => name === event)![1](member, member);
      expect(directory.invalidate).toHaveBeenCalledWith('guild-1');
    }
    directory.invalidate.mockClear();
    await client.on.mock.calls.find(([name]) => name === Events.GuildDelete)![1]({ id: 'guild-1' });
    expect(directory.invalidate).toHaveBeenCalledWith('guild-1');
  });

  it('ignores out-of-scope guild events in a local run before invoking handlers', async () => {
    const selectedGuild = '100000000000000001';
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const reports = { handleThreadMessageDelete: jest.fn().mockResolvedValue(undefined) };
    const config = { updateServerConfig: jest.fn().mockResolvedValue({}) };
    const handler = buildHandler({ client, reportIntakeService: reports, configService: config });
    await handler.setupEventHandlers();
    const deleted = client.on.mock.calls.find(([name]) => name === Events.MessageDelete)?.[1];
    const left = client.on.mock.calls.find(([name]) => name === Events.GuildDelete)?.[1];
    setLocalGuildScope(selectedGuild);
    try {
      await deleted({ guildId: '100000000000000002', channelId: 'thread', id: 'message' });
      await left({ id: '100000000000000002' });
      expect(reports.handleThreadMessageDelete).not.toHaveBeenCalled();
      expect(config.updateServerConfig).not.toHaveBeenCalled();
      await deleted({ guildId: selectedGuild, channelId: 'thread', id: 'message' });
      await left({ id: selectedGuild });
      expect(reports.handleThreadMessageDelete).toHaveBeenCalledWith({
        guildId: selectedGuild,
        threadId: 'thread',
        messageId: 'message',
      });
      expect(config.updateServerConfig).toHaveBeenCalledWith(selectedGuild, { is_active: false });
    } finally {
      setLocalGuildScope(undefined);
    }
  });

  it('scopes message edits by the new message when the old partial has no guild', async () => {
    const selected = '100000000000000001';
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const reports = { handleThreadMessageUpdate: jest.fn().mockResolvedValue(undefined) };
    await buildHandler({ client, reportIntakeService: reports }).setupEventHandlers();
    const updated = client.on.mock.calls.find(([event]) => event === Events.MessageUpdate)?.[1];
    setLocalGuildScope(selected);
    try {
      const message = { guildId: selected, id: 'message' };
      await updated({ guildId: null, id: 'message' }, message);
      expect(reports.handleThreadMessageUpdate).toHaveBeenCalledWith(message);
      await updated(message, { guildId: '100000000000000002', id: 'message' });
      expect(reports.handleThreadMessageUpdate).toHaveBeenCalledTimes(1);
    } finally {
      setLocalGuildScope(undefined);
    }
  });

  it('scopes partial member updates by the new member guild', async () => {
    const selected = '100000000000000001';
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const directory = { snapshot: jest.fn(), invalidate: jest.fn() };
    await buildHandler({ client, reportMemberDirectory: directory }).setupEventHandlers();
    const updated = client.on.mock.calls.find(([event]) => event === Events.GuildMemberUpdate)?.[1];
    setLocalGuildScope(selected);
    try {
      await updated({ partial: true }, { guild: { id: selected }, user: { bot: true } });
      expect(directory.invalidate).toHaveBeenCalledWith(selected);
      await updated(
        { guild: { id: selected }, partial: true },
        { guild: { id: '100000000000000002' }, user: { bot: true } }
      );
      expect(directory.invalidate).toHaveBeenCalledTimes(1);
    } finally {
      setLocalGuildScope(undefined);
    }
  });

  it('registers Discord event handlers with current event names', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const handler = buildHandler({ client });

    await handler.setupEventHandlers();

    expect(client.on).toHaveBeenCalledWith(Events.ClientReady, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(Events.MessageCreate, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(Events.GuildMemberAdd, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(Events.GuildMemberUpdate, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(Events.GuildMemberRemove, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(Events.GuildBanAdd, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(Events.InteractionCreate, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(Events.GuildCreate, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(Events.GuildDelete, expect.any(Function));
    expect(client.on).not.toHaveBeenCalledWith('ready', expect.any(Function));
  });

  it('marks a configured server inactive when Drasil leaves the guild', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const configService = {
      updateServerConfig: jest.fn().mockResolvedValue({}),
    };
    const handler = buildHandler({ client, configService });
    await handler.setupEventHandlers();
    const guildDeleteHandler = client.on.mock.calls.find(
      ([event]) => event === Events.GuildDelete
    )?.[1];

    await expect(
      guildDeleteHandler?.({ id: 'guild-1' } as unknown as Guild)
    ).resolves.toBeUndefined();

    expect(configService.updateServerConfig).toHaveBeenCalledWith('guild-1', {
      is_active: false,
    });
  });

  it('contains expired interactions without attempting another response', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const unknownInteractionError = Object.assign(new Error('Unknown interaction'), {
      code: 10062,
    });
    const interactionHandler = {
      handleButtonInteraction: jest.fn().mockRejectedValue(unknownInteractionError),
      handleStringSelectMenuInteraction: jest.fn(),
      handleModalSubmit: jest.fn(),
    };
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const handler = buildHandler({ client, interactionHandler });
    await handler.setupEventHandlers();
    const interactionCreateHandler = client.on.mock.calls.find(
      ([event]) => event === Events.InteractionCreate
    )?.[1];
    const interaction = {
      isChatInputCommand: jest.fn().mockReturnValue(false),
      isUserContextMenuCommand: jest.fn().mockReturnValue(false),
      isMessageContextMenuCommand: jest.fn().mockReturnValue(false),
      isButton: jest.fn().mockReturnValue(true),
      isStringSelectMenu: jest.fn().mockReturnValue(false),
      isModalSubmit: jest.fn().mockReturnValue(false),
      isRepliable: jest.fn().mockReturnValue(true),
      replied: false,
      deferred: false,
      reply: jest.fn(),
    };

    await expect(interactionCreateHandler?.(interaction as any)).resolves.toBeUndefined();

    expect(interaction.reply).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledWith(
      'Discord interaction is no longer valid (10062); skipping fallback response.'
    );
    expect(consoleError).not.toHaveBeenCalled();

    consoleWarn.mockRestore();
    consoleError.mockRestore();
  });

  it('does not reject when the fallback interaction response has expired', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const interactionHandler = {
      handleButtonInteraction: jest.fn().mockRejectedValue(new Error('button failed')),
      handleStringSelectMenuInteraction: jest.fn(),
      handleModalSubmit: jest.fn(),
    };
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const handler = buildHandler({ client, interactionHandler });
    await handler.setupEventHandlers();
    const interactionCreateHandler = client.on.mock.calls.find(
      ([event]) => event === Events.InteractionCreate
    )?.[1];
    const interaction = {
      isChatInputCommand: jest.fn().mockReturnValue(false),
      isUserContextMenuCommand: jest.fn().mockReturnValue(false),
      isMessageContextMenuCommand: jest.fn().mockReturnValue(false),
      isButton: jest.fn().mockReturnValue(true),
      isStringSelectMenu: jest.fn().mockReturnValue(false),
      isModalSubmit: jest.fn().mockReturnValue(false),
      isRepliable: jest.fn().mockReturnValue(true),
      replied: false,
      deferred: false,
      reply: jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('Unknown interaction'), { code: 10062 })),
    };

    await expect(interactionCreateHandler?.(interaction as any)).resolves.toBeUndefined();

    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'An error occurred while processing this interaction.',
      flags: MessageFlags.Ephemeral,
    });
    expect(consoleError).toHaveBeenCalledWith('Error handling interaction:', expect.any(Error));
    expect(consoleWarn).toHaveBeenCalledWith(
      'Discord interaction expired before the error response could be sent (10062).'
    );

    consoleWarn.mockRestore();
    consoleError.mockRestore();
  });

  it('contains unexpected recoverable event handler rejections', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const handler = buildHandler({ client });
    const eventError = new Error('event failed');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    (handler as any).handleMessage = jest.fn().mockRejectedValue(eventError);
    await handler.setupEventHandlers();
    const listener = client.on.mock.calls.find(([event]) => event === Events.MessageCreate)?.[1];

    await expect(listener?.({})).resolves.toBeUndefined();

    expect(consoleError).toHaveBeenCalledWith(
      'Unexpected error in recoverable Discord event "messageCreate":',
      eventError
    );
    consoleError.mockRestore();
  });

  it('keeps ready-time initialization outside the recoverable event boundary', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const handler = buildHandler({ client });
    const startupError = new Error('startup failed');
    (handler as any).handleReady = jest.fn().mockRejectedValue(startupError);
    await handler.setupEventHandlers();
    const readyListener = client.on.mock.calls.find(([event]) => event === Events.ClientReady)?.[1];

    await expect(readyListener?.()).rejects.toBe(startupError);
  });

  it('starts expired release reconciliation after ready-time initialization', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1', tag: 'bot#0001' } };
    const caseRoleReleaseReconciliationService = { start: jest.fn() };
    const handler = buildHandler({ client, caseRoleReleaseReconciliationService });
    await handler.setupEventHandlers();
    const readyListener = client.on.mock.calls.find(([event]) => event === Events.ClientReady)?.[1];

    await readyListener?.();

    expect(caseRoleReleaseReconciliationService.start).toHaveBeenCalledTimes(1);
  });
});
