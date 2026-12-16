'use client';
import { DiscordText } from '@/components/members/Person';
import { memberHeading } from '@/lib/casePresentation';
import { recordLabel } from '@/lib/recordLabel';

import { DiscordAvatar } from '@/components/DiscordAvatar';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { Timestamp } from '@/components/workspace/Timestamp';
import { serializeInboxLocation, type InboxLocation } from '@/lib/inboxLocation';
import type { ModerationInboxItem, ModerationInboxItemKind } from '@drasil/contracts';
import type { MouseEvent } from 'react';
import styles from './InboxWorkspace.module.css';

export const inboxKindLabels: Record<ModerationInboxItemKind, string> = {
  case: 'Case',
  submitted_report: 'Submitted report',
  observed_alert: 'Observed alert',
  report_attention: 'Reporter follow-up',
  support_attention: 'Support reply',
  pending_screening: 'Pending screening',
};
export function itemLabel(item: ModerationInboxItem): string {
  if (item.kind !== 'support_attention') return inboxKindLabels[item.kind];
  switch (item.sourceMetadata?.subtype) {
    case 'quarantine_breach':
      return 'Containment breach';
    case 'recovery_reply':
      return 'Recovery reply';
    default:
      return 'Support reply';
  }
}
function sourceDate(item: ModerationInboxItem): { label: string; value: string | null } {
  switch (item.kind) {
    case 'support_attention':
      return {
        label: item.sourceMetadata?.subtype === 'quarantine_breach' ? 'Posted' : 'Reply sent',
        value: item.sourceMetadata?.eventAt ?? null,
      };
    case 'report_attention':
      return { label: 'Reply sent', value: item.sourceMetadata?.eventAt ?? null };
    case 'observed_alert':
      return { label: 'Detected', value: item.sourceMetadata?.eventAt ?? null };
    case 'pending_screening':
      return { label: 'Pending since', value: item.sourceMetadata?.pendingSince ?? null };
    case 'case':
      return { label: 'Opened', value: item.createdAt };
    case 'submitted_report':
      return { label: 'Report created', value: item.createdAt };
  }
}
export function isPlainInboxClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
export interface InboxQueueProps {
  readonly guildId: string;
  readonly items: readonly ModerationInboxItem[];
  readonly location: InboxLocation;
  readonly onSelect: (id: string) => void;
}
export function InboxQueue({ guildId, items, location, onSelect }: InboxQueueProps) {
  return (
    <>
      {items.length === 0 ? (
        <p className={styles.empty}>No inbox items match these filters.</p>
      ) : (
        <ul className={styles.queueList}>
          {items.map((item) => {
            const date = sourceDate(item);
            const name = item.subject.displayLabel;
            const userId = item.subject.userId;
            const label = memberHeading(name, userId);
            const linked =
              item.kind === 'submitted_report' &&
              item.links.some((link) => link.label === 'Linked case');
            const breach = item.sourceMetadata?.subtype === 'quarantine_breach';
            const status = recordLabel(item.statusLabel);
            const repeated =
              status.toLowerCase() === itemLabel(item).toLowerCase() ||
              (item.kind === 'case' && item.statusLabel === 'pending') ||
              (item.kind === 'submitted_report' && item.statusLabel === 'submitted');
            // Reply and alert times can be missing or far older than their queue update.
            const showUpdate =
              item.updatedAt &&
              (!date.value ||
                (item.kind !== 'submitted_report' &&
                  item.kind !== 'case' &&
                  Math.abs(Date.parse(item.updatedAt) - Date.parse(date.value)) >= 60_000));
            return (
              <li key={item.id}>
                <a
                  data-inbox-item={item.id}
                  data-kind={item.kind}
                  aria-current={item.id === location.selectedItemId ? 'true' : undefined}
                  href={`/admin/guild/${encodeURIComponent(guildId)}/inbox?${serializeInboxLocation({ ...location, selectedItemId: item.id, trackedRequestId: null })}`}
                  onClick={(event) => {
                    if (isPlainInboxClick(event)) {
                      event.preventDefault();
                      onSelect(item.id);
                    }
                  }}
                >
                  <span className={styles.rowIdentity}>
                    <DiscordAvatar
                      className={styles.initial}
                      kind={item.kind}
                      url={item.subject.avatarUrl}
                      userId={userId}
                      guildId={guildId}
                      fallback={
                        !userId || label !== name
                          ? '?'
                          : (Array.from(label.trim())[0]?.toUpperCase() ?? '?')
                      }
                    />
                    <span>
                      <strong>
                        <bdi>{label}</bdi>
                      </strong>
                      <span className={styles.rowKind}>
                        {itemLabel(item)}
                        {item.signalLabel ? ` · ${recordLabel(item.signalLabel)}` : ''}
                      </span>
                    </span>
                  </span>
                  <span className={styles.rowSummary}>
                    {item.summary ? (
                      <DiscordText
                        text={item.summary}
                        member={userId ? { id: userId, displayLabel: label } : undefined}
                        inlineOnly
                      />
                    ) : linked ? (
                      <span className={styles.linked}>
                        <WorkspaceIcon name="list" size={13} /> Linked to a case
                      </span>
                    ) : null}
                  </span>
                  <span className={styles.rowMeta}>
                    {!repeated && (
                      <span
                        className={styles.rowStatus}
                        data-severity={breach ? 'danger' : undefined}
                      >
                        {status}
                      </span>
                    )}
                    {item.stale && (
                      <span className={styles.rowStatus} data-severity="warning">
                        Stale
                      </span>
                    )}
                    {(date.value || !showUpdate) && (
                      <span className={styles.rowDate}>
                        <Timestamp compact prefix={date.label} value={date.value} />
                      </span>
                    )}
                    {showUpdate && (
                      <span className={styles.rowDate}>
                        <Timestamp compact prefix="Queue updated" value={item.updatedAt} />
                      </span>
                    )}
                  </span>
                  <span className={styles.rowArrow}>
                    <WorkspaceIcon name="chevron" size={16} />
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
