import { emptyProtocolState, type ProtocolState } from '@drasil/application';
import { MessageContextRepository } from '../../repositories/MessageContextRepository';
import { getPrismaClient } from '../testDb';

const describeIntegration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;
describeIntegration('published advertising protocol', () => {
  it('loads the guild-bound revision and stores bounded policy evidence outside suspicious history', async () => {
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
      repeat: { count: 2, windowMinutes: 30 },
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
    await db.$executeRaw`UPDATE moderation_protocols SET revision=2 WHERE server_id=${guildId}`;
    await expect(repository.loadPublishedProtocol(guildId)).rejects.toThrow();
  });
});
