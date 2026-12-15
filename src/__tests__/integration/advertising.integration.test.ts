import { emptyProtocolState, type ProtocolState } from '@drasil/application';
import type { Message } from 'discord.js';
import { mock } from 'jest-mock-extended';
import { decidePitch, prepareAdvertising } from '../../services/advertising';
import { DetectionOrchestrator } from '../../services/DetectionOrchestrator';
import type { IGPTService } from '../../services/GPTService';
import type { IHeuristicService } from '../../services/HeuristicService';
import { DetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import {
  MessageContextRepository,
  MESSAGE_CONTEXT_USER_LIMIT,
} from '../../repositories/MessageContextRepository';
import { getPrismaClient } from '../testDb';

const describeIntegration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;
describeIntegration('published advertising protocol', () => {
  async function setup(count = 2) {
    const db = getPrismaClient();
    const repository = new MessageContextRepository(db);
    const guildId = '910000000000000001';
    const userId = '910000000000000002';
    const channelId = '910000000000000003';
    const messageId = '910000000000000004';
    await db.servers.create({ data: { guild_id: guildId } });
    await db.users.create({ data: { discord_id: userId, username: 'Sample' } });
    const advertising = {
      channelId,
      invitedReplies: 'allow',
      repeat: { count, windowMinutes: 30 },
    } as const;
    const state: ProtocolState = {
      ...emptyProtocolState(guildId),
      history: [
        {
          revision: 1,
          authorId: userId,
          rehearsedBy: userId,
          activatedBy: userId,
          exampleSet: 'v1',
          edit: { kind: 'advertising', ...advertising },
          rule: { trap: 'manual', guidance: '', advertising },
        },
      ],
    };
    await db.$executeRaw`INSERT INTO moderation_protocols (server_id,revision,state) VALUES (${guildId},1,${JSON.stringify(state)}::jsonb)`;
    return { db, repository, guildId, userId, channelId, messageId, state };
  }

  it('holds a new pitch after ordinary posts evict two earlier offers within the same window', async () => {
    const { repository, guildId, userId, channelId, messageId } = await setup(3);
    const now = Date.now();
    const total = MESSAGE_CONTEXT_USER_LIMIT + 2;
    for (let i = 0; i < total; i++) {
      await repository.recordMessage({
        serverId: guildId,
        userId,
        channelId,
        messageId: String(910000000000000100n + BigInt(i)),
        contentPreview: i < 2 ? 'Commissions open.' : 'Thanks for the feedback.',
        createdAt: new Date(now - (total - i) * 1000),
        expiresAt: new Date(now + 60_000),
      });
    }
    const history = await repository.findRecentByServerAndUser(guildId, userId);
    expect(history).toHaveLength(MESSAGE_CONTEXT_USER_LIMIT);
    expect(history.every((row) => row.content_preview === 'Thanks for the feedback.')).toBe(true);

    const cache = new Map<string, Message>();
    const message = {
      id: messageId,
      guildId,
      channelId,
      createdTimestamp: now,
      author: { id: userId },
      member: { id: userId },
      content: 'Commissions open.',
      channel: { messages: { cache } },
    } as unknown as Message;
    cache.set(messageId, message);
    const scan = await prepareAdvertising(
      { message, history, repository, channel: [] },
      guildId,
      userId,
      message.content
    );
    if (!scan) throw new Error('Expected the published advertising rule to apply');
    const decision = await decidePitch(
      scan,
      { kind: 'pitch', current_index: 0, prior_pitch_indices: [], invitation_index: null },
      'clear'
    );
    expect(decision).toMatchObject({
      outcome: 'staff',
      evidenceIds: [messageId],
      reason: expect.stringMatching(/history/i),
    });
  });

  it('loads the guild-bound revision and stores bounded policy evidence outside suspicious history', async () => {
    const { db, repository, guildId, userId, channelId, messageId, state } = await setup();
    await expect(repository.loadPublishedProtocol(guildId)).resolves.toEqual(state);
    await expect(repository.loadPublishedProtocol(channelId)).resolves.toEqual(
      emptyProtocolState(channelId)
    );
    const trace = { revision: 1, outcome: 'allow', evidenceIds: [messageId] };
    await repository.recordMessage({
      serverId: guildId,
      userId,
      channelId,
      messageId,
      contentPreview: 'My portfolio',
      contentFeatures: { advertising: trace },
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const rows = await repository.findRecentByServerAndUser(guildId, userId);
    expect(rows[0].content_features.advertising).toEqual(trace);
    expect(await db.detection_events.count()).toBe(0);
    const earlier = await db.detection_events.create({
      data: {
        server_id: guildId,
        user_id: userId,
        detection_type: 'suspicious_content',
        confidence: 0,
        reasons: ['Repeat pitch'],
        metadata: {
          advertising_review_only: true,
          excluded_from_accounting: true,
          observed_notification_message_id: 'still-open',
        },
      },
    });
    const heuristic = mock<IHeuristicService>();
    heuristic.analyzeMessage.mockReturnValue({ result: 'OK', reasons: [] });
    const gpt = mock<IGPTService>();
    gpt.analyzeProfile.mockResolvedValue({
      result: 'OK',
      confidence: 0.1,
      reasons: [],
      reasonCodes: [],
      primarySignal: 'none',
      summary: 'Invited offer',
      model: 'test',
      promptVersion: 'test',
      isFallback: false,
      advertising: {
        kind: 'pitch',
        current_index: 0,
        prior_pitch_indices: [1],
        invitation_index: 2,
      },
    });
    const detector = new DetectionOrchestrator(
      heuristic,
      gpt,
      new DetectionEventsRepository(db),
      new UserRepository(db),
      new ServerRepository(db)
    );
    const cache = new Map<string, Message>();
    const post = (id: string, authorId: string, createdTimestamp: number, content: string) => {
      const message = {
        id,
        guildId,
        channelId,
        createdTimestamp,
        content,
        member: { id: authorId },
        author: { id: authorId, bot: false },
        channel: { messages: { cache } },
      } as unknown as Message;
      cache.set(id, message);
      return message;
    };
    const time = rows[0].created_at.getTime();
    const invite = post(
      '910000000000000005',
      '910000000000000006',
      time + 1,
      'May I see your work?'
    );
    const reply = post('910000000000000007', userId, time + 2, 'Here is my portfolio.');
    const result = await detector.detectMessage(
      guildId,
      userId,
      reply.content,
      {
        username: 'Sample',
        recentMessages: [],
        accountCreatedAt: new Date(0),
        joinedServerAt: new Date(0),
      },
      {
        forceGpt: true,
        advertising: { message: reply, channel: [invite], history: rows, repository },
      }
    );
    expect(result.advertising).toMatchObject({
      outcome: 'allow',
      evidenceIds: [reply.id, invite.id],
    });
    expect(await db.detection_events.findMany()).toEqual([earlier]);
    await db.$executeRaw`UPDATE moderation_protocols SET revision=2 WHERE server_id=${guildId}`;
    await expect(repository.loadPublishedProtocol(guildId)).rejects.toThrow();
  });
});
