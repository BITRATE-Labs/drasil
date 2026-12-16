import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ProfileBanner } from './Person';

it('shows only the requested member’s Discord banner for this server or their global account', () => {
  const guildId = '910000000000000004';
  const userId = '910000000000000007';
  const global = `https://cdn.discordapp.com/banners/${userId}/art.webp?size=512`;
  const local = `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/banners/art.webp?size=512`;
  const render = (src: string | null) =>
    renderToStaticMarkup(createElement(ProfileBanner, { src, guildId, userId }));
  for (const url of [local, global]) expect(render(url)).toContain(`src="${url}"`);
  for (const url of [
    null,
    local.replace(guildId, '910000000000000005'),
    local.replace(userId, guildId),
    global.replace(userId, guildId),
    global.replace('cdn.discordapp.com', 'example.org'),
    global.replace('banners', 'avatars'),
    global.replace('art', '../other'),
  ])
    expect(render(url)).toBe('');
});
