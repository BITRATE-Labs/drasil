import { emptyProtocolState } from '../protocols';
import { loadPublishedProtocol } from './protocols';

const guildId = '910000000000000001';

it('reads only the published state and keeps a server without a rule manual', async () => {
  const client = { query: jest.fn().mockResolvedValue({ rows: [] }) };
  await expect(loadPublishedProtocol(client, guildId)).resolves.toEqual(
    emptyProtocolState(guildId)
  );
  expect(client.query).toHaveBeenCalledWith(expect.stringContaining('from moderation_protocols '), [
    guildId,
  ]);
  expect(client.query.mock.calls[0][0]).not.toContain('proposals');
});

it.each([
  { state: emptyProtocolState('910000000000000002'), revision: 0 },
  { state: emptyProtocolState(guildId), revision: 1 },
  { state: { ...emptyProtocolState(guildId), history: [{ revision: 5 }] }, revision: 5 },
])('rejects corrupt, stale or cross-server published state', async (row) => {
  const client = { query: jest.fn().mockResolvedValue({ rows: [row] }) };
  await expect(loadPublishedProtocol(client, guildId)).rejects.toThrow();
});
