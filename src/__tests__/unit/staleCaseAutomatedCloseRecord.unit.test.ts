import type { Client } from 'discord.js';
import {
  createBotCaseDependencies,
  type BotCaseDependencies,
} from '../../application/adapters/cases';

const automation = {
  reason: 'inactivity' as const,
  inactivityDays: 30,
  lastActivityAt: '2026-10-01T00:00:00.000Z',
};

async function closeWith(extra: { warningException?: 'rollout_backlog' }): Promise<unknown[]> {
  const closeCaseNoAction = jest.fn().mockResolvedValue(1);
  const deps = createBotCaseDependencies({
    client: { guilds: { fetch: async () => ({ id: 'guild-1' }) } } as unknown as Client,
    userModerationService: { closeCaseNoAction },
  } as unknown as BotCaseDependencies);
  await deps.workflows.closeNoAction({
    guildId: 'guild-1',
    targetUserId: 'user-1',
    actorId: 'drasil:stale-case',
    automation: { ...automation, ...extra },
  } as Parameters<typeof deps.workflows.closeNoAction>[0]);
  return closeCaseNoAction.mock.calls[0].slice(3);
}

describe('automated close record', () => {
  it('records a normal inactivity closure without an exception', async () => {
    const [note, metadata] = await closeWith({});
    expect(note).toBe('Closed automatically after 30 days without activity.');
    expect(metadata).not.toHaveProperty('warning_exception');
  });

  it('records the exception in the note and metadata of a backlog closure', async () => {
    const [note, metadata] = await closeWith({ warningException: 'rollout_backlog' });
    expect(note).toBe(
      'Closed automatically after 30 days without activity. Already overdue when automatic closing began, so the 7-day warning period was not applied.'
    );
    expect(metadata).toMatchObject({
      actor_kind: 'system',
      reason: 'inactivity',
      inactivity_days: 30,
      warning_exception: 'rollout_backlog',
    });
  });
});
