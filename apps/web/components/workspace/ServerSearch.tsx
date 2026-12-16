'use client';
import { useRef } from 'react';
import { useServerControlsReady } from './useServerControlsReady';
import { WorkspaceIcon } from './WorkspaceIcon';
import styles from './ServerSearch.module.css';

export function ServerSearch({
  query,
  onChange,
}: {
  readonly query: string;
  readonly onChange: (value: string) => void;
}) {
  const interactive = useServerControlsReady();
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className={styles.search}>
      <WorkspaceIcon name="search" size={17} />
      <input
        type="text"
        role="searchbox"
        disabled={!interactive}
        aria-busy={interactive ? undefined : true}
        placeholder={interactive ? 'Find a server' : 'Preparing search…'}
        aria-label="Find a server"
        ref={ref}
        value={query}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {query && (
        <button
          type="button"
          aria-label="Clear server search"
          onClick={() => {
            onChange('');
            ref.current?.focus();
          }}
        >
          <WorkspaceIcon name="close" size={16} />
        </button>
      )}
    </div>
  );
}
