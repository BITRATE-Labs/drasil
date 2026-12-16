'use client';

import { Avatar, AvatarFallback, AvatarImage } from '@bitrate-labs/design-system/ui/avatar';
import styles from './DiscordAvatar.module.css';

interface DiscordAvatarProps {
  readonly url?: string | null;
  readonly userId?: string | null;
  readonly guildId?: string;
  readonly fallback: string;
  readonly className?: string;
  readonly kind?: string;
}

// Case snapshots contain either the member's server avatar or their global Discord avatar.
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

export function DiscordAvatar({
  url,
  userId,
  guildId,
  fallback,
  className = '',
  kind,
}: DiscordAvatarProps) {
  const src = discordProfileImage(url, userId, guildId);
  return (
    <Avatar
      key={src}
      className={[styles.avatar, className].join(' ')}
      aria-hidden="true"
      data-kind={kind}
    >
      {src && (
        <AvatarImage
          keepMounted
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          src={src}
        />
      )}
      <AvatarFallback>{fallback || '?'}</AvatarFallback>
    </Avatar>
  );
}
