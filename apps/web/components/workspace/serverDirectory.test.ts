import { describe, expect, it } from 'vitest';
import { serverBannerUrl, serverGroups, serverIconUrl, serverInitials } from './serverDirectory';

const guild = {
  id: '910000000000000001',
  name: 'Test Community',
  icon: 'b'.repeat(32),
  readiness: 'ready' as const,
};
describe('server picker', () => {
  it('requests animation only for an animated Discord hash', () => {
    const animated = { ...guild, icon: 'a_' + guild.icon };
    expect(serverIconUrl(guild)).toBe(
      `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.webp?size=128`
    );
    expect(serverIconUrl(animated)).toBe(
      `https://cdn.discordapp.com/icons/${guild.id}/${animated.icon}.webp?size=128&animated=true`
    );
    expect(serverIconUrl(animated, false)).toBe(serverIconUrl(animated)?.split('&')[0]);
  });
  it('uses a still WebP for the backdrop, even when the server banner can animate', () => {
    for (const banner of [guild.icon, 'a_' + guild.icon]) {
      expect(serverBannerUrl({ ...guild, banner })).toBe(
        'https://cdn.discordapp.com/banners/' + guild.id + '/' + banner + '.webp?size=512'
      );
    }
    expect(serverBannerUrl({ id: 'invalid', banner: guild.icon })).toBeNull();
    for (const banner of [null, undefined, '', 'a_../image', 'https://example.invalid/image'])
      expect(serverBannerUrl({ ...guild, banner })).toBeNull();
  });
  it('does not construct icon requests from missing or malformed server identities', () => {
    expect(serverIconUrl({ ...guild, id: 'not/a-server' })).toBeNull();
    for (const icon of [
      undefined,
      null,
      'https://example.invalid/icon',
      '../image',
      'a_..',
      'x'.repeat(32),
    ])
      expect(serverIconUrl({ ...guild, icon })).toBeNull();
    expect(serverInitials(guild.name)).toBe('TC');
    expect(serverInitials('  🥁   club ')).toBe('🥁C');
    expect(serverInitials(' ')).toBe('?');
  });
  it('separates ready workspaces from installation, preserves order and filters locally', () => {
    const setup = { ...guild, id: '2', readiness: 'needs_setup' as const };
    const absent = {
      ...guild,
      id: '3',
      name: 'Not installed',
      readiness: 'not_installed' as const,
    };
    const input = [setup, absent, guild];
    expect(serverGroups(input, '')).toEqual({ ready: [guild], setup: [setup, absent] });
    expect(serverGroups(input, '  TEST ')).toEqual({ ready: [guild], setup: [setup] });
    expect(serverGroups(input, 'other')).toEqual({ ready: [], setup: [] });
  });
});
