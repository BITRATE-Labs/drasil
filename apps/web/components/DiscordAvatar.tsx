'use client';

import { discordProfileImage } from '@/lib/discordProfileImage';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import styles from './DiscordAvatar.module.css';

interface DiscordAvatarProps {
  readonly url?: string | null;
  readonly userId?: string | null;
  readonly guildId?: string;
  readonly fallback: string;
  readonly className?: string;
  readonly kind?: string;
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
