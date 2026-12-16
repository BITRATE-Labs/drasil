// A saved avatar may belong to a single server or to the global Discord profile.
// Never request an arbitrary URL or borrow another member's picture for a report.
export function discordProfileImage(
  url: string | null | undefined,
  userId?: string | null,
  guildId?: string
): string | null {
  if (!url || userId === null) return null;
  if (/^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png(?:\?size=\d+)?$/.test(url))
    return url;
  const match =
    /^https:\/\/cdn\.discordapp\.com\/(?:guilds\/(\d+)\/users\/(\d+)\/avatars|avatars\/(\d+))\/[a-zA-Z0-9_-]+\.(?:webp|png|jpe?g|gif)(?:\?[\w=&.-]+)?$/.exec(
      url
    );
  if (!match || (userId !== undefined && (match[2] ?? match[3]) !== userId)) return null;
  if (match[1] && guildId && match[1] !== guildId) return null;
  return url;
}
