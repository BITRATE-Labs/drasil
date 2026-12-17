import { useId, useState } from 'react';
import { moderationInboxItemKindSchema } from '@drasil/contracts';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import {
  isModerationInboxSavedViewActive,
  moderationInboxSavedViews,
  type ModerationInboxViewControls,
} from '@/lib/moderationInboxViewModel';
import { inboxKindLabels } from './InboxQueue';
import styles from './InboxWorkspace.module.css';

const primaryViews = moderationInboxSavedViews.filter((view) =>
  ['all', 'cases', 'reports', 'observed_alerts'].includes(view.id)
);
const secondaryViews = moderationInboxSavedViews.filter((view) => !primaryViews.includes(view));

export function InboxFilters({
  controls,
  onChange,
  count,
}: {
  readonly controls: ModerationInboxViewControls;
  readonly onChange: (next: ModerationInboxViewControls) => void;
  readonly count: number;
}) {
  const [open, setOpen] = useState(false);
  const filterId = useId();
  const active = moderationInboxSavedViews.find((view) =>
    isModerationInboxSavedViewActive({ ...controls, searchQuery: '' }, view)
  );
  const filterLabel = active ? (secondaryViews.includes(active) ? active.label : null) : 'Custom';
  function viewButton(view: (typeof moderationInboxSavedViews)[number]) {
    return (
      <button
        type="button"
        key={view.id}
        aria-pressed={view.id === active?.id}
        onClick={() => onChange({ ...view.controls, searchQuery: controls.searchQuery })}
      >
        {view.id === 'observed_alerts' ? 'Alerts' : view.label}
      </button>
    );
  }
  return (
    <div className={styles.controls}>
      <h2 className={styles.queueHeading} tabIndex={-1}>
        Inbox <span>{count}</span>
      </h2>
      <label className={styles.search}>
        <WorkspaceIcon name="search" size={16} />
        <input
          aria-label="Search inbox"
          type="search"
          placeholder="Search, paste a mention or ID"
          value={controls.searchQuery}
          onChange={(event) => onChange({ ...controls, searchQuery: event.target.value })}
        />
        <span aria-hidden="true">Search</span>
      </label>
      <button
        type="button"
        className={styles.filterToggle}
        aria-expanded={open}
        aria-controls={filterId}
        onClick={() => setOpen(!open)}
      >
        <WorkspaceIcon name="filter" size={16} />
        Filters
        {filterLabel && <span>{filterLabel}</span>}
      </button>
      <div id={filterId} hidden={!open} className={styles.advanced}>
        <div className={styles.extraViews}>{secondaryViews.map(viewButton)}</div>
        <label>
          Kind
          <select
            aria-label="Inbox kind"
            value={controls.kind}
            onChange={(event) => {
              const value = event.target.value;
              const parsed = moderationInboxItemKindSchema.safeParse(value);
              if (value === 'all' || parsed.success)
                onChange({ ...controls, kind: parsed.success ? parsed.data : 'all' });
            }}
          >
            <option value="all">All kinds</option>
            {moderationInboxItemKindSchema.options.map((kind) => (
              <option key={kind} value={kind}>
                {inboxKindLabels[kind]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Freshness
          <select
            aria-label="Inbox freshness"
            value={controls.freshness}
            onChange={(event) => {
              const value = event.target.value;
              if (
                value === 'all' ||
                value === 'fresh' ||
                value === 'stale' ||
                value === 'attention'
              )
                onChange({ ...controls, freshness: value });
            }}
          >
            {Object.entries({
              all: 'Any age',
              fresh: 'Fresh',
              stale: 'Stale',
              attention: 'Replies',
            }).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Sort
          <select
            aria-label="Inbox sort"
            value={controls.sortMode}
            onChange={(event) => {
              const value = event.target.value;
              if (
                value === 'priority' ||
                value === 'newest' ||
                value === 'oldest' ||
                value === 'stale'
              )
                onChange({ ...controls, sortMode: value });
            }}
          >
            {Object.entries({
              priority: 'Priority',
              newest: 'Newest first',
              oldest: 'Oldest first',
              stale: 'Stale first',
            }).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>

        <button type="button" onClick={() => onChange(moderationInboxSavedViews[0].controls)}>
          Clear filters
        </button>
      </div>
      <div className={styles.presets} role="group" aria-label="Inbox views">
        {primaryViews.map(viewButton)}
      </div>
    </div>
  );
}
