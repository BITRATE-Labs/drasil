import { moderationInboxItemKindSchema, type ModerationInboxLink } from '@drasil/contracts';
import type { WorkspaceItemDetail } from './moderationWorkspaceTypes';
import {
  isModerationInboxSavedViewActive,
  moderationInboxSavedViews,
  type ModerationInboxViewControls,
} from './moderationInboxViewModel';

export interface InboxLocation {
  readonly from?: 'unified';
  readonly start?: number;
  readonly controls: ModerationInboxViewControls;
  readonly selectedItemId: string | null;
  readonly trackedRequestId: string | null;
}

export function parseInboxStart(value: string | string[] | null | undefined): number {
  if (typeof value !== 'string' || !/^\d{1,3}$/.test(value)) return 0;
  const start = Number(value);
  return start > 0 && start < 200 ? start : 0;
}

export function unifiedInboxHref(start: number): string {
  const offset = parseInboxStart(String(start));
  return offset ? `/admin/inbox?start=${offset}` : '/admin/inbox';
}

function setUnifiedOrigin(params: URLSearchParams, start = 0): void {
  params.set('from', 'unified');
  const offset = parseInboxStart(String(start));
  if (offset) params.set('start', String(offset));
}

export function unifiedReviewHref(guildId: string, selected: string | null, start = 0): string {
  const params = new URLSearchParams();
  if (selected) params.set('selected', selected);
  setUnifiedOrigin(params, start);
  return `/admin/guild/${encodeURIComponent(guildId)}/inbox?${params}`;
}

export function fullRecordLink(detail: WorkspaceItemDetail): ModerationInboxLink | null {
  const base = `/admin/guild/${encodeURIComponent(detail.item.guildId)}`;
  switch (detail.kind) {
    case 'submitted_report':
    case 'report_attention': {
      const id = detail.kind === 'submitted_report' ? detail.report.id : detail.intake.id;
      return { url: `${base}/reports/${encodeURIComponent(id)}`, label: 'Open report' };
    }
    case 'case':
    case 'support_attention': {
      const id =
        detail.kind === 'case'
          ? detail.data.detail.id
          : (detail.caseData?.detail.id ?? detail.item.sourceMetadata?.caseId);
      return id ? { url: `${base}/cases/${encodeURIComponent(id)}`, label: 'Open case' } : null;
    }
    default:
      return null;
  }
}

function parseViewTiming(
  freshness: string | null,
  sort: string | null,
  defaults: ModerationInboxViewControls
) {
  return {
    freshness:
      freshness === 'all' ||
      freshness === 'stale' ||
      freshness === 'fresh' ||
      freshness === 'attention'
        ? freshness
        : defaults.freshness,
    sortMode:
      sort === 'priority' || sort === 'newest' || sort === 'oldest' || sort === 'stale'
        ? sort
        : defaults.sortMode,
  };
}

export function parseInboxLocation(params: URLSearchParams): InboxLocation {
  const preset =
    moderationInboxSavedViews.find((view) => view.id === params.get('view')) ??
    moderationInboxSavedViews[0];
  const kind = params.get('kind');
  const parsedKind = moderationInboxItemKindSchema.safeParse(kind);
  const freshness = params.get('freshness');
  const sort = params.get('sort');
  const selectedItemId = params.get('selected') || null;
  const unified = params.getAll('from').length === 1 && params.get('from') === 'unified';
  const starts = params.getAll('start');
  return {
    from: unified ? 'unified' : undefined,
    start: unified && starts.length === 1 ? parseInboxStart(starts[0]) : undefined,
    controls: {
      kind: kind === 'all' ? kind : parsedKind.success ? parsedKind.data : preset.controls.kind,

      ...parseViewTiming(freshness, sort, preset.controls),

      searchQuery: params.get('q') ?? preset.controls.searchQuery,
    },
    selectedItemId,
    trackedRequestId: selectedItemId ? params.get('request') || null : null,
  };
}

export function serializeInboxLocation(location: InboxLocation): URLSearchParams {
  const params = new URLSearchParams();
  const preset = moderationInboxSavedViews.find((view) =>
    isModerationInboxSavedViewActive(location.controls, view)
  );
  if (location.from === 'unified') setUnifiedOrigin(params, location.start);
  if (preset) params.set('view', preset.id);
  params.set('kind', location.controls.kind);
  params.set('freshness', location.controls.freshness);
  params.set('sort', location.controls.sortMode);
  if (location.controls.searchQuery) params.set('q', location.controls.searchQuery);
  if (location.selectedItemId) {
    params.set('selected', location.selectedItemId);
    if (location.trackedRequestId) params.set('request', location.trackedRequestId);
  }
  return params;
}

/** Only an explicit, same-guild return carries continuation intent. Consumed on arrival. */
export function explicitInboxReturnHref(guildId: string, href: string): string {
  const url = new URL(href, 'https://internal.invalid');
  if (
    url.origin !== 'https://internal.invalid' ||
    url.pathname !== `/admin/guild/${encodeURIComponent(guildId)}/inbox`
  )
    return href;
  const selected = parseInboxLocation(url.searchParams).selectedItemId;
  if (!selected) return href;
  url.searchParams.set('resume', selected);
  return `${url.pathname}${url.search}`;
}
