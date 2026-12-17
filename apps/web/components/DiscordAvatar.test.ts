import { expect, it } from 'vitest';
import { discordProfileImage } from '@/lib/discordProfileImage';

const guild = '910000000000000004';
const user = '910000000000000007';
const cdn = 'https://cdn.discordapp.com';
const global = `${cdn}/avatars/${user}/a_face.gif?size=128`;
const local = `${cdn}/guilds/${guild}/users/${user}/avatars/face.webp`;
const fallback = `${cdn}/embed/avatars/5.png`;

it.each([global, local, fallback, `${cdn}/embed/avatars/0.png?size=64`])(
  'accepts a matching account or default avatar (%s)',
  (url) => expect(discordProfileImage(url, user, guild)).toBe(url)
);

it.each([
  global.replace(user, guild),
  local.replace(user, guild),
  local.replace(guild, user),
  global.replace('cdn.discordapp.com', 'example.org'),
  local.replace('https:', 'http:'),
  fallback.replace('5.png', '6.png'),
])('rejects unrelated avatars (%s)', (url) => {
  expect(discordProfileImage(url, user, guild)).toBeNull();
});

it('does not assign any picture to an explicitly unknown subject', () => {
  for (const url of [global, local, fallback])
    expect(discordProfileImage(url, null, guild)).toBeNull();
});
