'use client';

import { MemberId } from '@/components/members/MemberId';
import { PersonLink, DiscordText } from '@/components/members/Person';
import { DiscordAvatar } from '@/components/DiscordAvatar';
import { DetectionReason } from '@/components/cases/DetectionReason';
import { detectionSignal, memberHeading } from '@/lib/casePresentation';
import { CaseEvidenceReader } from '@/components/cases/CaseEvidenceReader';
import { recordLabel } from '@/components/cases/caseRecordLabel';
import {
  CaseWorkspaceController,
  type CaseCleanupActions,
} from '@/components/cases/CaseWorkspaceController';
import { ChannelConversation } from '@/components/cases/ChannelConversation';
import {
  ConfirmedAction,
  type ConfirmedActionDescriptor,
} from '@/components/workspace/actions/ConfirmedAction';
import { Timestamp } from '@/components/workspace/Timestamp';
import { filterCaseKindActions } from '@/lib/caseActionEligibility';
import {
  caseMaintenanceActions,
  closeCaseEffect,
  pendingTrapReview,
  verificationEffect,
} from '@/lib/caseActionEffects';
import type { ConversationSource } from '@/lib/conversationTypes';
import {
  matchesWorkspaceActionRequest,
  type WorkspaceRequestTarget,
} from '@/lib/inboxActionReceipts';
import type { ModerationActionRequestSummary } from '@/lib/moderationActionRequestDataAdapter';
import type { ReplyReadState, WorkspaceItemDetail } from '@/lib/moderationWorkspaceTypes';
import type { WorkspaceActions, WorkspaceMutation } from '@/lib/workspaceActionTypes';
import {
  moderationInboxActionSchema,
  type ModerationInboxAction,
  type ModerationInboxItem,
  type ReportEvidenceItem,
} from '@drasil/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EvidenceContent } from '../cases/EvidenceContent';
import { evidenceLabel } from '@/lib/evidenceSources';
import { ReportIdentityReview } from './ReportIdentityReview';
import { reportIntakeStatusLabel } from '@drasil/contracts';
import { inboxKindLabels } from './InboxQueue';
import styles from './InboxWorkspace.module.css';

export function inboxDetailRequests(
  detail: WorkspaceItemDetail
): readonly ModerationActionRequestSummary[] {
  switch (detail.kind) {
    case 'case':
      return detail.data.requests;
    case 'submitted_report':
    case 'observed_alert':
      return detail.requests;
    case 'report_attention':
    case 'support_attention':
    case 'pending_screening':
      return [];
  }
}
function requestTarget(detail: WorkspaceItemDetail, action?: string): WorkspaceRequestTarget {
  return {
    guildId: detail.item.guildId,
    kind:
      detail.kind === 'report_attention' ||
      detail.kind === 'support_attention' ||
      detail.kind === 'pending_screening' ||
      (detail.kind === 'observed_alert' && action === 'acknowledge')
        ? 'attention'
        : detail.kind,
    recordId:
      detail.kind === 'report_attention' ||
      detail.kind === 'support_attention' ||
      (detail.kind === 'observed_alert' && action === 'acknowledge')
        ? (detail.item.queueItemId ?? detail.item.sourceId)
        : detail.item.sourceId,
    targetUserId: detail.item.subject.userId,
  };
}
export function matchingInboxRequests(
  detail: WorkspaceItemDetail
): readonly ModerationActionRequestSummary[] {
  return inboxDetailRequests(detail).filter((request) =>
    [
      ...moderationInboxActionSchema.options,
      ...([
        'preview_case_message_deletion',
        'execute_case_message_deletion',
        'ban_case_user_with_message_cleanup',
      ] as const),
    ].some((action) =>
      matchesWorkspaceActionRequest(request, requestTarget(detail, action), action)
    )
  );
}
const routineCaseActions: readonly ModerationInboxAction[] = [
  'verify_user',
  'close_no_action',
  'kick_user',
  'ban_user',
];
function actionTone(action: ModerationInboxAction): ConfirmedActionDescriptor['tone'] {
  switch (action) {
    case 'verify_user':
      return 'positive';
    case 'kick_user':
      return 'warning';
    case 'ban_user':
    case 'ban_by_id':
      return 'danger';
    default:
      return 'neutral';
  }
}
// Specialized preview/generation-bound controls are composed by the later case-tool controller.
function detailActions(detail: WorkspaceItemDetail): readonly ModerationInboxAction[] {
  switch (detail.kind) {
    case 'case':
      return filterCaseKindActions(detail.data.detail, [
        ...routineCaseActions,
        'ban_by_id',
        'sync_existing_ban',
        'refresh_notification',
        'repair_thread',
        'create_thread',
        'reopen_case',
      ]);
    case 'submitted_report':
      return ['open_case', 'ban_user', 'mark_actioned', 'dismiss_no_action', 'mark_false_positive'];
    case 'observed_alert':
      return [
        'acknowledge',
        'open_case',
        'kick_user',
        'ban_user',
        'dismiss_no_action',
        'mark_false_positive',
      ];
    case 'report_attention':
    case 'support_attention':
      return detail.item.queueItemId ? ['acknowledge'] : [];
    case 'pending_screening':
      return [];
  }
}
const advancedTools: Partial<
  Record<ModerationInboxAction, { label: string; description: string }>
> = {
  refresh_notification: {
    label: 'Update Discord alert',
    description:
      'Refresh the status and buttons on the existing staff alert in Discord. The case stays as it is.',
  },
  repair_thread: {
    label: 'Repair case thread',
    description:
      'Restore access to the verification thread or create a replacement. Drasil may reapply the case role and send the member a verification prompt.',
  },
  create_thread: {
    label: 'Create case thread',
    description:
      'Set up the verification thread for this member. Drasil may reapply the case role and send a verification prompt.',
  },
};

function actionLabel(action: ModerationInboxAction, detail: WorkspaceItemDetail): string {
  const tool = advancedTools[action];
  if (tool) return tool.label;
  switch (action) {
    case 'verify_user':
      if (detail.kind === 'case') {
        if (detail.data.detail.caseKind === 'compromised_account') return 'Verify and release';
        if (pendingTrapReview(detail.data)?.restore) return 'Restore access';
      }
      return 'Verify member';
    case 'kick_user':
      return 'Kick member';
    case 'ban_user':
      return 'Ban member';
    case 'ban_by_id':
      return 'Ban by ID';
    case 'open_case':
      return 'Open case';
    case 'close_no_action':
      return 'Close case';
    case 'dismiss_no_action':
      return detail.kind === 'submitted_report'
        ? 'Dismiss report'
        : detail.kind === 'observed_alert' && detail.automaticResponse
          ? 'Close alert'
          : 'Dismiss alert';
    case 'mark_false_positive':
      return 'Mark false positive';
    case 'mark_actioned':
      return 'Mark report actioned';
    case 'acknowledge':
      if (detail.kind === 'observed_alert') return 'Acknowledge response';
      return detail.item.sourceMetadata?.identityReview
        ? 'Acknowledge review'
        : detail.item.sourceMetadata?.attentionCleanupPending
          ? 'Retry acknowledgment cleanup'
          : 'Acknowledge reply';
    default:
      return recordLabel(action).replace(/^./, (letter) => letter.toUpperCase());
  }
}
function actionEffect(action: ModerationInboxAction, detail: WorkspaceItemDetail): string {
  const tool = advancedTools[action];
  if (tool) return tool.description;
  switch (action) {
    case 'ban_user':
      return 'Once banned, they can’t rejoin this server. Drasil will close their open cases here. Deleting their messages is a separate action.';
    case 'ban_by_id':
      return 'The ban prevents them from rejoining, even if they’ve already left. Drasil will close their open cases here. Deleting their messages is a separate action.';
    case 'kick_user':
      return 'They’ll be removed from this server and their open cases here will close. They can rejoin with an invite.';
    case 'verify_user':
      return verificationEffect(
        detail.kind === 'case' && detail.data.detail.caseKind === 'compromised_account'
      );
    case 'open_case':
      return 'Open a moderation case and apply the configured case role.';
    case 'close_no_action':
      return closeCaseEffect;
    case 'dismiss_no_action':
      return detail.kind === 'observed_alert' && detail.automaticResponse
        ? 'Finish reviewing this alert. Its recorded outcome and failed steps stay in history.'
        : 'Close this record without taking moderation action.';
    case 'mark_false_positive':
      return 'Record this detection or report as a false positive.';
    case 'mark_actioned':
      return 'Record that this report has been actioned.';
    case 'acknowledge':
      if (detail.kind === 'observed_alert')
        return 'Record that staff has seen this response. This does not change the recorded action outcome.';
      if (detail.item.sourceMetadata?.identityReview)
        return 'Record that staff has seen this review. The review remains open until resolved.';
      return `Clear this reply from the attention queue. The conversation remains available in Discord.${detail.kind === 'support_attention' && detail.subtype !== 'support_reply' ? ' This does not establish account recovery or release quarantine.' : ''}`;
    case 'sync_existing_ban':
      return 'Update this case from the existing Discord ban.';
    case 'reopen_case':
      return 'Reopen this moderation case.';
    default:
      return recordLabel(action);
  }
}
function bindAction(
  detail: WorkspaceItemDetail,
  action: ModerationInboxAction,
  actions: WorkspaceActions
): WorkspaceMutation | null {
  const guildId = detail.item.guildId;
  switch (detail.kind) {
    case 'case':
      if (
        action === 'verify_user' ||
        action === 'kick_user' ||
        action === 'ban_user' ||
        action === 'ban_by_id' ||
        action === 'sync_existing_ban' ||
        action === 'refresh_notification' ||
        action === 'repair_thread' ||
        action === 'create_thread' ||
        action === 'reopen_case' ||
        action === 'close_no_action'
      )
        return (form) =>
          actions.caseAction({ guildId, caseId: detail.item.sourceId, action }, form);
      return null;
    case 'submitted_report':
      if (
        action === 'open_case' ||
        action === 'ban_user' ||
        action === 'mark_actioned' ||
        action === 'dismiss_no_action' ||
        action === 'mark_false_positive'
      )
        return (form) =>
          actions.reportAction({ guildId, reportId: detail.item.sourceId, action }, form);
      return null;
    case 'observed_alert':
      if (action === 'acknowledge' && detail.item.queueItemId) {
        const queueItemId = detail.item.queueItemId;
        return (form) => actions.attentionAction({ guildId, queueItemId }, form);
      }
      if (
        action === 'open_case' ||
        action === 'kick_user' ||
        action === 'ban_user' ||
        action === 'dismiss_no_action' ||
        action === 'mark_false_positive'
      )
        return (form) =>
          actions.observedAction({ guildId, detectionId: detail.item.sourceId, action }, form);
      return null;
    case 'report_attention':
    case 'support_attention': {
      const queueItemId = detail.item.queueItemId;
      return action === 'acknowledge' && queueItemId
        ? (form) => actions.attentionAction({ guildId, queueItemId }, form)
        : null;
    }
    case 'pending_screening':
      return null;
  }
}
function isAllowed(detail: WorkspaceItemDetail, action: ModerationInboxAction): boolean {
  if (
    !detail.policy.allowedActions.includes(action) ||
    !detail.item.allowedActions.includes(action)
  )
    return false;
  if (detail.kind === 'case')
    return (
      detail.policy.canQueueCaseActions &&
      detail.data.detail.allowedActions.some((value) => value === action)
    );
  if (detail.kind === 'submitted_report')
    return (
      (action !== 'open_case' || detail.policy.canOpenReportCases) &&
      detail.report.allowedActions.some((value) => value === action)
    );
  if (detail.kind === 'observed_alert')
    return action === 'acknowledge' || detail.policy.canQueueCaseActions;
  return true;
}
function ReportEvidence({
  guildId,
  memberName,
  memberId,
  confirmedTargetId,
  items,
  sources = [],
}: {
  readonly guildId: string;
  readonly memberName: string;
  readonly memberId: string | null;
  readonly confirmedTargetId: string | null;
  readonly items: readonly ReportEvidenceItem[];
  readonly sources?: readonly ConversationSource[];
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const source = sources.find(
    (item) => `${item.recordKind}:${item.recordId}:${item.sourceKey}` === selected
  );
  function back(): void {
    setSelected(null);
    trigger.current?.focus();
    trigger.current?.scrollIntoView({ block: 'center' });
  }
  return (
    <section aria-label="Report evidence">
      <h2>Report evidence</h2>
      {selected ? (
        source ? (
          <ChannelConversation source={source} onBackToSource={back} />
        ) : (
          <section aria-label="Channel conversation">
            <p>This conversation is no longer available.</p>
            <button onClick={back}>Back to source</button>
          </section>
        )
      ) : null}
      {items.length ? (
        items.map((item) => (
          <article key={item.id} className={styles.source}>
            <h3>{evidenceLabel(item.kind)}</h3>
            <Timestamp value={item.createdAt} prefix="Recorded" />
            <EvidenceContent
              guildId={guildId}
              memberId={memberId}
              confirmedTargetId={confirmedTargetId}
              memberName={memberName}
              item={item}
            />
            {sources.some((candidate) => candidate.sourceKey === `evidence:${item.id}`) ? (
              <button
                onClick={(event) => {
                  const descriptor = sources.find(
                    (candidate) => candidate.sourceKey === `evidence:${item.id}`
                  );
                  if (descriptor) {
                    trigger.current = event.currentTarget;
                    setSelected(
                      `${descriptor.recordKind}:${descriptor.recordId}:${descriptor.sourceKey}`
                    );
                  }
                }}
              >
                View conversation
              </button>
            ) : null}
            {item.sourceMessageUrl ? (
              <a href={item.sourceMessageUrl} target="_blank" rel="noreferrer">
                View source in Discord
              </a>
            ) : null}
          </article>
        ))
      ) : (
        <p>No evidence attached.</p>
      )}
    </section>
  );
}
function Reply({ reply }: { readonly reply: ReplyReadState }) {
  return (
    <section aria-label="Latest reply">
      <h2>Latest reply</h2>
      {reply.kind === 'available' ? (
        <>
          <p>
            {reply.message.authorLabel} · <Timestamp value={reply.message.timestamp} />
          </p>
          <blockquote>{reply.message.content}</blockquote>
          {reply.message.attachments.map((attachment) => (
            <p key={attachment.id}>
              {attachment.url ? (
                <a href={attachment.url} target="_blank" rel="noreferrer">
                  {attachment.filename ?? 'Attachment'}
                </a>
              ) : (
                `${attachment.filename ?? 'Attachment'} · Link unavailable`
              )}
            </p>
          ))}
          <a href={reply.message.url} target="_blank" rel="noreferrer">
            Open reply in Discord
          </a>
        </>
      ) : (
        <>
          <p>Reply unavailable</p>
          {reply.sourceUrl ? (
            <a href={reply.sourceUrl} target="_blank" rel="noreferrer">
              Open reply in Discord
            </a>
          ) : null}
        </>
      )}
    </section>
  );
}
export interface InboxItemDetailProps {
  readonly embedded?: boolean;
  readonly guildName?: string;
  readonly queueItem?: ModerationInboxItem;
  readonly detail: WorkspaceItemDetail;
  readonly loadedAt: string;
  readonly returnHref: string;
  readonly trackedRequestId: string | null;
  readonly actions: WorkspaceActions;
  readonly onTrackedRequest: (id: string) => void;
  readonly available?: boolean;
  readonly cleanupActions?: CaseCleanupActions;
}
export function InboxItemDetail(props: InboxItemDetailProps) {
  return <SelectedDetail key={`${props.detail.item.guildId}:${props.detail.item.id}`} {...props} />;
}
function SelectedDetail({
  embedded,
  guildName,
  queueItem,
  detail,
  loadedAt,
  returnHref,
  trackedRequestId,
  actions,
  onTrackedRequest,
  available = true,
  cleanupActions,
}: InboxItemDetailProps) {
  const { item } = detail;
  const displayedActions = useMemo(() => {
    const eligible = detailActions(detail).filter((action) => isAllowed(detail, action));
    const historical =
      detail.kind === 'case'
        ? caseMaintenanceActions.filter((action) =>
            detail.data.requests.some(
              (request) =>
                request.status === 'completed' &&
                // Both labels dispatch repair_active_case; unknown historical intent uses Repair only.
                (action !== 'create_thread' || request.requestedAction === 'create_thread') &&
                matchesWorkspaceActionRequest(request, requestTarget(detail, action), action)
            )
          )
        : detail.kind === 'submitted_report'
          ? detailActions(detail).filter((action) =>
              detail.requests.some((request) =>
                matchesWorkspaceActionRequest(request, requestTarget(detail, action), action)
              )
            )
          : [];
    return [...new Set([...eligible, ...historical])];
  }, [detail]);
  const [offered, setOffered] = useState(() =>
    displayedActions.map((action) => ({ action, detail }))
  );
  const [pendingTrack, setPendingTrack] = useState<string | null>(null);
  // Each control already reconciles local and durable receipts. Keep competing
  // decisions visible but unavailable until all pending decisions settle.
  const [pendingDecisions, setPendingDecisions] = useState(0);
  const trackDecision = useCallback(() => {
    setPendingDecisions((count) => count + 1);
    return () => setPendingDecisions((count) => count - 1);
  }, []);
  const retainedActions = [
    ...new Set([...offered.map((entry) => entry.action), ...displayedActions]),
  ];
  const primaryActions =
    detail.kind === 'case'
      ? retainedActions.filter((action) => routineCaseActions.includes(action))
      : retainedActions;
  const maintenanceActions =
    detail.kind === 'case'
      ? retainedActions.filter(
          (action) => !routineCaseActions.includes(action) && !advancedTools[action]
        )
      : [];
  const scopedRequests = useMemo(() => matchingInboxRequests(detail), [detail]);
  const repairs = retainedActions.filter((action) => advancedTools[action]);
  useEffect(() => {
    setOffered((previous) =>
      displayedActions.every((action) => previous.some((entry) => entry.action === action))
        ? previous
        : [
            ...previous,
            ...displayedActions
              .filter((action) => !previous.some((entry) => entry.action === action))
              .map((action) => ({ action, detail })),
          ]
    );
  }, [displayedActions, detail]);
  useEffect(() => {
    if (
      pendingTrack &&
      scopedRequests.some((request) => request.id === pendingTrack) &&
      trackedRequestId !== pendingTrack
    )
      onTrackedRequest(pendingTrack);
  }, [pendingTrack, scopedRequests, trackedRequestId, onTrackedRequest]);
  const sameSubject =
    queueItem?.kind === item.kind &&
    queueItem.guildId === item.guildId &&
    queueItem.sourceId === item.sourceId &&
    queueItem.subject.userId === item.subject.userId;
  const namedReport =
    detail.kind === 'submitted_report' &&
    detail.report.targetUserId &&
    detail.report.targetUserId === item.subject.userId &&
    sameSubject &&
    queueItem.subject.displayLabel !== 'Target ' + item.subject.userId &&
    queueItem.subject.displayLabel !== item.subject.userId;
  const memberLabel =
    sameSubject &&
    (namedReport ||
      (item.kind === 'observed_alert' && item.subject.displayLabel === item.subject.userId))
      ? queueItem.subject.displayLabel
      : item.subject.displayLabel;
  const heading = memberHeading(memberLabel, item.subject.userId);
  const avatarUrl = item.subject.avatarUrl ?? (sameSubject ? queueItem.subject.avatarUrl : null);
  const target = {
    ...requestTarget(detail),
    guildId: item.guildId,
    guildName,
    memberLabel,
    label: `${item.subject.displayLabel}${item.subject.userId ? ` · ${item.subject.userId}` : ''} · ${item.sourceId}`,
    loadedAt,
    returnTo: returnHref,
  };
  const record =
    detail.kind === 'case'
      ? detail.data.detail
      : detail.kind === 'submitted_report'
        ? detail.report
        : null;
  function returnLink(href: string): string {
    const prefix = `/admin/guild/${encodeURIComponent(item.guildId)}/`;
    if (
      !href.startsWith(prefix) ||
      (!href.startsWith(`${prefix}cases/`) && !href.startsWith(`${prefix}reports/`))
    )
      return href;
    const url = new URL(href, 'https://internal.invalid');
    url.searchParams.set('returnTo', returnHref);
    return `${url.pathname}${url.search}${url.hash}`;
  }
  const prefix = `/admin/guild/${encodeURIComponent(item.guildId)}`;
  const recordHref =
    detail.kind === 'case'
      ? `${prefix}/cases/${encodeURIComponent(detail.data.detail.id)}`
      : detail.kind === 'submitted_report'
        ? `${prefix}/reports/${encodeURIComponent(detail.report.id)}`
        : detail.kind === 'report_attention'
          ? `${prefix}/reports/${encodeURIComponent(detail.intake.id)}`
          : detail.kind === 'support_attention' && (detail.caseData || item.sourceMetadata?.caseId)
            ? `${prefix}/cases/${encodeURIComponent(detail.caseData?.detail.id ?? item.sourceMetadata?.caseId ?? '')}`
            : item.detailHref;
  function renderAction(action: ModerationInboxAction) {
    // Keep an offered action's real target mounted after its queue association disappears.
    // Fresh eligibility still gates submission; a replacement queue row cannot retarget this result.
    const offeredDetail = offered.find((entry) => entry.action === action)?.detail ?? detail;
    const submit = bindAction(offeredDetail, action, actions);
    if (!submit) return null;
    const currentTarget = { ...target, ...requestTarget(detail, action) };
    const actionTarget = { ...target, ...requestTarget(offeredDetail, action) };
    const proof =
      action === 'ban_user' || action === 'kick_user' || action === 'ban_by_id'
        ? detail.policy.decisionProofs?.[action]
        : undefined;
    const matching = scopedRequests.filter((request) =>
      matchesWorkspaceActionRequest(request, currentTarget, action)
    );
    const durable =
      matching.find((request) => request.id === trackedRequestId) ?? matching[0] ?? null;
    const decision = detail.kind === 'case' && routineCaseActions.includes(action);
    const waiting = decision && pendingDecisions > 0;
    return (
      <ConfirmedAction
        key={action}
        onPending={decision ? trackDecision : undefined}
        hideTrigger={
          decision && detail.data.detail.status !== 'pending' && !isAllowed(detail, action)
        }
        target={actionTarget}
        action={{
          id: action,
          fields: proof ? [{ name: 'decisionProof', value: proof }] : undefined,
          tone: actionTone(action),
          label: actionLabel(action, detail),
          description: actionEffect(action, detail),
          disabledReason: waiting
            ? 'Another decision is pending for this case.'
            : !available
              ? 'This item is no longer pending in the inbox. Review its recorded result.'
              : `${actionLabel(action, detail)} is no longer available for this record. Review its current status.`,
          disabled:
            waiting ||
            !available ||
            !isAllowed(detail, action) ||
            actionTarget.recordId !== currentTarget.recordId ||
            actionTarget.kind !== currentTarget.kind ||
            actionTarget.targetUserId !== currentTarget.targetUserId,
          reasonRequired:
            action === 'kick_user'
              ? detail.policy.kickReasonRequired
              : action === 'ban_user' || action === 'ban_by_id'
                ? detail.policy.banReasonRequired
                : false,
        }}
        durableRequest={durable}
        record={record}
        cleanupJob={
          detail.kind === 'case' && durable?.messageDeletionJobId
            ? (detail.data.cleanup?.jobs.find((job) => job.id === durable.messageDeletionJobId) ??
              null)
            : null
        }
        submit={async (form) => {
          const result = await submit(form);
          if (result.kind === 'request') setPendingTrack(result.receipt.id);
          return result;
        }}
      />
    );
  }
  if (detail.kind === 'case')
    return (
      <CaseWorkspaceController
        embedded={embedded}
        data={{ ...detail.data, loadedAt }}
        actions={actions}
        cleanupActions={cleanupActions}
        returnHref={returnHref}
        actionArea={
          <section
            className={[styles.actions, styles.decisions].join(' ')}
            aria-label="Case decisions"
          >
            {primaryActions.map(renderAction)}
          </section>
        }
        advanced={
          repairs.length ? (
            <section aria-label="Discord repairs" className={styles.repairs}>
              {repairs.map((action) => (
                <div key={action}>
                  <p>{advancedTools[action]?.description}</p>
                  {renderAction(action)}
                </div>
              ))}
            </section>
          ) : null
        }
        maintenance={
          maintenanceActions.length ? (
            <section className={styles.actions} aria-label="Case maintenance">
              {maintenanceActions.map(renderAction)}
            </section>
          ) : null
        }
      />
    );
  return (
    <article className={styles.record}>
      <header>
        <p className={styles.muted}>
          {detail.kind === 'submitted_report' ? 'Report' : inboxKindLabels[detail.kind]} ·{' '}
          {recordLabel(item.statusLabel)}
        </p>
        <h1>
          {detail.kind === 'report_attention' && !detail.intake.targetUserId ? (
            'Report review'
          ) : (
            <>
              {item.subject.userId && avatarUrl && (
                <DiscordAvatar
                  className={styles.initial}
                  url={avatarUrl}
                  userId={item.subject.userId}
                  guildId={item.guildId}
                  fallback={heading === memberLabel ? Array.from(heading)[0]?.toUpperCase() : '?'}
                />
              )}
              {item.subject.userId ? (
                <PersonLink userId={item.subject.userId} guildId={item.guildId} label={heading} />
              ) : (
                <bdi>{heading}</bdi>
              )}
            </>
          )}
        </h1>
        {item.title !== inboxKindLabels[detail.kind] && <p>{item.title}</p>}
        {detail.kind === 'report_attention' ? (
          <>
            {!detail.intake.targetUserId && <p>Target not confirmed</p>}
            <details className={styles.muted} key={detail.intake.id}>
              <summary>Account details</summary>
              <p>
                Reporter{' '}
                <PersonLink
                  guildId={item.guildId}
                  userId={detail.intake.reporterId}
                  label={detail.intake.reporterDisplayName}
                />
              </p>
              <MemberId label="Reporter" userId={detail.intake.reporterId} />
              {detail.intake.targetUserId && (
                <MemberId label="Target" userId={detail.intake.targetUserId} />
              )}
              <p>Report ID {detail.intake.id}</p>
            </details>
          </>
        ) : item.subject.userId ? (
          heading !== item.subject.userId && (
            <details className={styles.muted} key={item.subject.userId}>
              <summary>Account details</summary>
              {detail.kind === 'submitted_report' &&
                detail.report.targetDisplayName &&
                detail.report.targetDisplayName !== memberLabel && (
                  <p>
                    Discord username <bdi>{detail.report.targetDisplayName}</bdi>
                  </p>
                )}
              <MemberId userId={item.subject.userId} />
              {detail.kind === 'submitted_report' && (
                <MemberId label="Reporter" userId={detail.report.reporterId} />
              )}
            </details>
          )
        ) : (
          <p>Target not confirmed</p>
        )}
        {(detail.kind !== 'submitted_report' || item.updatedAt !== detail.report.createdAt) && (
          <p className={styles.muted}>
            Updated <Timestamp value={item.updatedAt} />
          </p>
        )}
        {item.summary !== null &&
        !(
          detail.kind === 'observed_alert' && detail.detection.reasons.join(' ') === item.summary
        ) ? (
          <p>
            <DiscordText text={item.summary} guildId={item.guildId} />
          </p>
        ) : null}
      </header>
      <div className={styles.links}>
        {recordHref ? (
          <a href={returnLink(recordHref)}>
            {detail.kind === 'submitted_report' || detail.kind === 'report_attention'
              ? 'Open report'
              : 'Open case'}
          </a>
        ) : null}
        {item.subject.userId ? (
          <a
            href={`/admin/guild/${encodeURIComponent(item.guildId)}/members/${encodeURIComponent(item.subject.userId)}`}
          >
            Member history
          </a>
        ) : null}
        {item.links.map((link) => (
          <a
            key={`${link.label}:${link.url}`}
            href={returnLink(link.url)}
            target={link.url.startsWith('https://') ? '_blank' : undefined}
            rel={link.url.startsWith('https://') ? 'noreferrer' : undefined}
          >
            {link.label}
          </a>
        ))}
      </div>
      {detail.kind === 'submitted_report' ? (
        <>
          <dl>
            <dt>Reporter</dt>
            <dd>
              <PersonLink
                guildId={item.guildId}
                userId={detail.report.reporterId}
                label={detail.report.reporterDisplayName}
              />
            </dd>
            <dt>Submitted</dt>
            <dd>
              <Timestamp value={detail.report.createdAt} />
            </dd>
          </dl>
          <ReportEvidence
            guildId={item.guildId}
            memberId={item.subject.userId}
            memberName={heading}
            items={detail.report.evidence}
            confirmedTargetId={detail.report.targetUserId}
            sources={detail.conversationSources}
          />
        </>
      ) : detail.kind === 'observed_alert' ? (
        <section>
          <h2>Detection</h2>
          <p>
            {recordLabel(detail.detection.detectionType)}
            {detectionSignal(detail.detection.detectionType, detail.detection.confidence) !==
              null && ` · ${Math.round(detail.detection.confidence * 100)}% confidence`}
          </p>
          <p>
            Detected <Timestamp value={detail.detection.detectedAt} />
          </p>
          {detail.automaticResponse?.action === 'kick' &&
          detail.automaticResponse.outcome === 'failed' ? (
            <p>
              Open Member history to review existing cases or use Open Case for further moderation.
            </p>
          ) : null}
          {detail.reviewClosure ? (
            <p>
              Last review closed by{' '}
              <PersonLink guildId={item.guildId} userId={detail.reviewClosure.actorId} />,{' '}
              <Timestamp value={detail.reviewClosure.closedAt} />
            </p>
          ) : null}
          <ul>
            {detail.detection.reasons.map((reason, index) => (
              <li key={index}>
                <DetectionReason
                  guildId={item.guildId}
                  type={detail.detection.detectionType}
                  reason={reason}
                />
              </li>
            ))}
          </ul>
          {detail.detection.sourceMessageUrl ? (
            <a href={detail.detection.sourceMessageUrl} target="_blank" rel="noreferrer">
              Open detection in Discord
            </a>
          ) : null}
        </section>
      ) : detail.kind === 'report_attention' ? (
        <>
          <p>{detail.intake.statusLabel ?? reportIntakeStatusLabel(detail.intake.status)}</p>
          <ReportIdentityReview review={detail.intake.identityReview} />
          <Reply reply={detail.reply} />
          <ReportEvidence
            guildId={item.guildId}
            memberId={item.subject.userId}
            memberName={heading}
            items={detail.intake.evidence}
            confirmedTargetId={detail.intake.targetUserId}
          />
        </>
      ) : detail.kind === 'support_attention' ? (
        <>
          <p>
            {detail.subtype === 'quarantine_breach'
              ? 'Containment breach'
              : detail.subtype === 'recovery_reply'
                ? 'Account recovery reply'
                : 'Support reply'}
          </p>
          <Reply reply={detail.reply} />
          {detail.caseData ? (
            <CaseEvidenceReader detail={detail.caseData.detail} report={detail.caseData.report} />
          ) : null}
        </>
      ) : (
        <section>
          <h2>Discord membership screening</h2>
          <dl>
            <dt>Pending since</dt>
            <dd>
              <Timestamp value={detail.screening.pendingSince} />
            </dd>
            <dt>Attention threshold</dt>
            <dd>
              {detail.screening.thresholdDays === null
                ? 'Threshold not recorded'
                : `${detail.screening.thresholdDays} days`}
            </dd>
            <dt>Last checked</dt>
            <dd>
              <Timestamp value={detail.screening.lastCheckedAt} />
            </dd>
          </dl>
        </section>
      )}
      {primaryActions.length ? (
        <section className={styles.actions} aria-label="Moderation actions">
          {primaryActions.map(renderAction)}
        </section>
      ) : null}
    </article>
  );
}
