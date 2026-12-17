import { unconfiguredGuildRecord } from '../../../../../packages/application/testing/guildSetupFixture';
import { userActionContext } from '../../../../../packages/application/testing/userActionContext';
import { describe, expect, it, vi } from 'vitest';
import { createApprovedSetupExecutor } from './setup';
import { setupServerRecordSchema, type SetupSelectionResources } from '@drasil/application';

function setupExecutor(loadGuildResources?: (guildId: string) => Promise<SetupSelectionResources>) {
  const state = setupServerRecordSchema.parse({
    ...unconfiguredGuildRecord(),
    admin_channel_id: 'admin',
    heuristic_message_timeframe_seconds: 10,
  });
  const updateGuildSetup = vi.fn(async () => state);
  const executor = createApprovedSetupExecutor({
    adapter: {
      provider: 'postgres',
      getServer: async () => state,
      listConfiguredGuildIds: async () => new Set(),
      listActiveGuildSetup: async () => new Map(),
      updateGuildSetup,
    },
    authority: {
      loadFresh: async () => ({
        guildId: 'guild',
        userId: 'actor',
        present: true,
        owner: true,
        permissions: '8',
        roleIds: [],
      }),
    },
    provider: { isConfigured: () => true },
    loadGuildResources,
  });
  return { executor, updateGuildSetup, state };
}

const context = userActionContext({ userId: 'actor', source: 'mcp', requestId: 'execution' });
describe('approved setup executor', () => {
  it('passes the exact full approved state to the narrow atomic web write', async () => {
    const { executor, updateGuildSetup, state } = setupExecutor();
    const result = await executor.execute(
      context,
      { kind: 'update_setup', changes: { userReportReasonRequired: false } },
      { kind: 'setup', approvedState: state }
    );
    expect(result).toMatchObject({ kind: 'update_setup' });
    expect(updateGuildSetup).toHaveBeenCalledWith(
      { guildId: 'guild', updatedBy: 'actor', userReportReasonRequired: false },
      { approvedState: state }
    );
    await expect(
      executor.execute(
        context,
        { kind: 'disable_lockdown' },
        { kind: 'setup', approvedState: state }
      )
    ).rejects.toMatchObject({ code: 'unsupported_direct_workflow' });
    expect(updateGuildSetup).toHaveBeenCalledTimes(1);
  });
});

it('rechecks supplied channel IDs at execution even when equal to the approved value, and allows clearing', async () => {
  const loadGuildResources = vi.fn(async () => ({ roles: [], channels: [] }));
  const { executor, updateGuildSetup, state } = setupExecutor(loadGuildResources);
  await expect(
    executor.execute(
      context,
      { kind: 'update_setup', changes: { adminChannelId: 'admin' } },
      { kind: 'setup', approvedState: state }
    )
  ).rejects.toMatchObject({ code: 'binding_mismatch' });
  expect(updateGuildSetup).not.toHaveBeenCalled();
  await expect(
    executor.execute(
      context,
      { kind: 'update_setup', changes: { adminChannelId: null } },
      { kind: 'setup', approvedState: state }
    )
  ).resolves.toMatchObject({ kind: 'update_setup' });
  expect(loadGuildResources).toHaveBeenCalledTimes(1);
  expect(updateGuildSetup).toHaveBeenCalledTimes(1);
});
