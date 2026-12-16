'use client';

import { serverIconUrl, serverInitials, type ServerIdentity } from './serverDirectory';
import { useServerImage } from './useServerImage';
import styles from './ServerIcon.module.css';

interface ServerIconProps {
  readonly guild: ServerIdentity;
  readonly size: 'tile' | 'row' | 'menu' | 'current';
}

/** Native picture chooses a still image before requesting any bytes in reduced-motion mode. */
export function ServerIcon({ guild, size }: ServerIconProps) {
  const image = useServerImage(serverIconUrl(guild));
  const still = serverIconUrl(guild, false);
  const palette = Array.from(guild.name).reduce((sum, c) => sum + c.codePointAt(0)!, 0) % 5;
  return (
    <span
      className={styles.icon}
      aria-hidden="true"
      data-size={size}
      data-tint={image ? undefined : palette}
      data-initials={image ? undefined : serverInitials(guild.name)}
    >
      {image && (
        <picture>
          {still && still !== image.src && (
            <source media="(prefers-reduced-motion: reduce)" srcSet={still} />
          )}
          <img
            {...image}
            width={128}
            height={128}
            alt=""
            loading={size === 'current' ? 'eager' : 'lazy'}
          />
        </picture>
      )}
    </span>
  );
}
