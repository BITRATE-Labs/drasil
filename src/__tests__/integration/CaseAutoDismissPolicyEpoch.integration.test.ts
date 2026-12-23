import { getCaseAutoDismissSettings } from '@drasil/application';
import { ServerRepository } from '../../repositories/ServerRepository';
import type { ServerSettings } from '../../repositories/types';
import { readPolicyEpoch } from '../../services/staleCaseDismissal/policy';
import { getPrismaClient } from '../testDb';

const suite = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;
const guildId = 'auto-dismiss-epoch-guild';
const OBSERVED = {
  case_auto_dismiss_policy_seen: 'true:30',
  case_auto_dismiss_policy_since: '2026-01-01T00:00:00.000Z',
};

suite('inactivity policy epoch on settings writes (integration)', () => {
  const servers = (): ServerRepository => new ServerRepository(getPrismaClient());

  async function observed(): Promise<void> {
    await servers().getOrCreateServer(guildId);
    await servers().updateSettings(guildId, OBSERVED);
  }

  async function settings(): Promise<Record<string, unknown>> {
    return { ...((await servers().findByGuildId(guildId))?.settings ?? {}) };
  }

  // The next sweep's view: a cleared stamp starts a new epoch, so old warnings no longer count.
  async function nextSweepStartsNewEpoch(): Promise<boolean> {
    const current = await settings();
    const now = new Date('2026-12-01T00:00:00.000Z');
    const { epoch } = readPolicyEpoch(current, getCaseAutoDismissSettings(current), now);
    return epoch.since.getTime() === now.getTime();
  }

  // Web setup persists with this merge; Prisma has no client for that adapter here.
  async function webMerge(patch: ServerSettings): Promise<void> {
    await getPrismaClient().$executeRaw`
      INSERT INTO servers (guild_id, settings) VALUES (${guildId}, ${JSON.stringify(patch)}::jsonb)
      ON CONFLICT (guild_id) DO UPDATE SET settings = coalesce(servers.settings, '{}'::jsonb) || excluded.settings`;
  }

  it('starts a new epoch when the policy is turned off and on with no sweep between', async () => {
    await observed();
    await servers().updateSettings(guildId, { case_auto_dismiss_enabled: false });
    await servers().updateSettings(guildId, { case_auto_dismiss_enabled: true });
    expect((await settings()).case_auto_dismiss_policy_seen).toBeUndefined();
    expect(await nextSweepStartsNewEpoch()).toBe(true);
  });

  it('starts a new epoch when setup changes the day count', async () => {
    await observed();
    await servers().updateSetupIfUnchanged(guildId, undefined, {
      settings: { case_auto_dismiss_inactivity_days: 45 },
    });
    expect(await nextSweepStartsNewEpoch()).toBe(true);
  });

  it('starts a new epoch when the web setup merge re-enables the policy', async () => {
    await observed();
    await webMerge({ case_auto_dismiss_enabled: false });
    await servers().updateSettings(guildId, OBSERVED);
    await webMerge({ case_auto_dismiss_enabled: true });
    expect(await nextSweepStartsNewEpoch()).toBe(true);
  });

  it('keeps the epoch for unrelated writes and the sweep stamp itself', async () => {
    await observed();
    await servers().updateSettings(guildId, { case_review_reminder_repeat_hours: 12 });
    await webMerge({ case_review_very_stale_days: 5 });
    expect(await settings()).toMatchObject(OBSERVED);
    expect(await nextSweepStartsNewEpoch()).toBe(false);
  });
});
