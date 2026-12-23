import type { CaseSummary } from '@drasil/contracts';
import {
  caseSignal,
  formatConfidence,
  formatDetectionType,
  formatPresenceState,
  formatUtc,
} from './casePresentation';

export type CaseHistoryPresenceFilter =
  'all' | 'banned' | 'in_server' | 'kicked' | 'left_or_removed' | 'unknown';

export type CaseHistorySortMode = 'newest' | 'oldest' | 'signal' | 'last_action';

export const caseHistoryPresenceFilterOptions: readonly {
  readonly label: string;
  readonly value: CaseHistoryPresenceFilter;
}[] = [
  { value: 'all', label: 'All outcomes' },
  { value: 'banned', label: 'Banned' },
  { value: 'kicked', label: 'Kicked' },
  { value: 'in_server', label: 'Still in server' },
  { value: 'left_or_removed', label: 'Left or removed' },
  { value: 'unknown', label: 'Unknown' },
];

export const caseHistorySortOptions: readonly {
  readonly label: string;
  readonly value: CaseHistorySortMode;
}[] = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'signal', label: 'Highest signal' },
  { value: 'last_action', label: 'Last action' },
];

export function historyActionLabel(item: CaseSummary): string {
  if (item.closureSource === 'inactivity_policy') return 'Closed automatically after inactivity';
  if (item.status === 'verified' && item.lastActionType === 'verify') {
    if (item.verificationSource === 'security_check') return 'Verified automatically';
    if (item.verificationSource === 'moderator') return 'Verified by staff';
    return 'Verified';
  }
  return item.lastActionType ? formatDetectionType(item.lastActionType) : 'None recorded';
}

function caseSearchText(item: CaseSummary): string {
  return [
    item.id,
    item.userId,
    item.userIdentity.displayLabel,
    item.userIdentity.username,
    item.userIdentity.globalName,
    item.userIdentity.nickname,
    item.latestDetectionType,
    formatDetectionType(item.latestDetectionType),
    formatPresenceState(item.presenceState),
    item.lastActionType,
    historyActionLabel(item),
    item.presenceState,
    ...item.surfaces.map((surface) => `${surface.kind} ${surface.label} ${surface.url}`),
  ]
    .filter((value): value is string => Boolean(value))
    .join(' ')
    .toLowerCase();
}

function sortCases(cases: readonly CaseSummary[], sortMode: CaseHistorySortMode): CaseSummary[] {
  return [...cases].sort((left, right) => {
    switch (sortMode) {
      case 'oldest':
        return Date.parse(left.updatedAt) - Date.parse(right.updatedAt);
      case 'signal':
        return (caseSignal(right) ?? -1) - (caseSignal(left) ?? -1);
      case 'last_action':
        return (left.lastActionType ?? '').localeCompare(right.lastActionType ?? '');
      case 'newest':
        return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
    }
  });
}

export function getVisibleHistoryCases(
  cases: readonly CaseSummary[],
  presenceFilter: CaseHistoryPresenceFilter,
  searchQuery: string,
  sortMode: CaseHistorySortMode
): CaseSummary[] {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filtered = cases.filter((item) => {
    if (presenceFilter !== 'all' && item.presenceState !== presenceFilter) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    return caseSearchText(item).includes(normalizedQuery);
  });

  return sortCases(filtered, sortMode);
}

export function buildVisibleHistoryExportText(
  guildId: string,
  cases: readonly CaseSummary[]
): string {
  const lines = [
    [
      'case_id',
      'user_id',
      'user',
      'presence',
      'latest_detection',
      'signal',
      'last_action',
      'resolved_or_updated',
      'detail_path',
    ].join('\t'),
  ];

  for (const item of cases) {
    lines.push(
      [
        item.id,
        item.userId,
        item.userIdentity.displayLabel,
        formatPresenceState(item.presenceState),
        formatDetectionType(item.latestDetectionType),
        formatConfidence(caseSignal(item)),
        historyActionLabel(item),
        formatUtc(item.updatedAt),
        `/admin/guild/${guildId}/cases/${item.id}`,
      ].join('\t')
    );
  }

  return lines.join('\n');
}
