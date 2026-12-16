'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ReportEvidenceItem } from '@drasil/contracts';
import { ChannelConversation } from '@/components/cases/ChannelConversation';
import { EvidenceSource } from '@/components/cases/EvidenceSource';
import type { ConversationSource } from '@/lib/conversationTypes';
import { groupEvidenceSources, type EvidenceSourceGroup } from '@/lib/evidenceSources';
import styles from './InboxReview.module.css';

interface ReportEvidenceProps {
  readonly guildId: string;
  readonly actions?: ReactNode;
  readonly memberName: string;
  readonly memberId: string | null;
  readonly confirmedTargetId: string | null;
  readonly reportId: string;
  readonly items: readonly ReportEvidenceItem[];
  readonly sources?: readonly ConversationSource[];
}

export function ReportEvidence({
  guildId,
  memberName,
  memberId,
  confirmedTargetId,
  reportId,
  items,
  sources = [],
  actions,
}: ReportEvidenceProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const conversation = useRef<HTMLDivElement | null>(null);
  const groups = groupEvidenceSources({ report: { evidence: items } });
  const statement = groups.find((group) =>
    group.records.some(
      (record) =>
        record.kind === 'reporter_text' &&
        record.source?.versionState !== 'superseded' &&
        record.content?.trim()
    )
  );
  const lead = statement ?? groups[0];
  const available = sources.filter(
    (source) =>
      source.recordKind === 'report' && source.recordId === reportId && source.guildId === guildId
  );
  const selectedSource = available.find((source) => source.sourceKey === selected);
  useEffect(() => {
    if (selected) conversation.current?.scrollIntoView({ block: 'start' });
  }, [selected]);
  function back(): void {
    setSelected(null);
    trigger.current?.focus({ preventScroll: true });
    trigger.current?.scrollIntoView({ block: 'center' });
  }
  function renderSource(group: EvidenceSourceGroup) {
    // A Discord link alone doesn't grant access to the conversation.
    const matches = (source: ConversationSource) =>
      source.url === group.url &&
      group.records.some((record) => source.sourceKey === `evidence:${record.sourceId}`);
    // A refresh can reorder records saved from the same Discord message.
    const descriptor =
      selectedSource && matches(selectedSource) ? selectedSource : available.find(matches);
    return (
      <div key={group.id} className={styles.source}>
        <EvidenceSource
          inReport
          guildId={guildId}
          member={{ id: memberId, displayLabel: memberName }}
          confirmedTargetId={confirmedTargetId}
          source={group}
          onOpenConversation={
            descriptor &&
            ((event) => {
              trigger.current = event.currentTarget;
              setSelected(descriptor.sourceKey);
              if (selected === descriptor.sourceKey)
                conversation.current?.scrollIntoView({ block: 'start' });
            })
          }
        />
        {descriptor && descriptor === selectedSource && (
          <div ref={conversation} className={styles.conversation}>
            <ChannelConversation
              key={descriptor.sourceKey}
              source={descriptor}
              onBackToSource={back}
            />
          </div>
        )}
      </div>
    );
  }
  return (
    <section aria-label="Report evidence" className={styles.evidence}>
      {selected && !selectedSource && (
        <section aria-label="Channel conversation">
          <p>This conversation is no longer available.</p>
          <button type="button" onClick={back}>
            Back to source
          </button>
        </section>
      )}
      {lead && renderSource(lead)}
      {actions}
      {groups.filter((group) => group !== lead).map(renderSource)}
      {!items.length && <p>No evidence attached.</p>}
    </section>
  );
}
