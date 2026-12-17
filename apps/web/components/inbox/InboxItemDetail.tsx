'use client';

import { InboxReview } from './InboxReview';
import {
  CaseWorkspaceController,
  type CaseCleanupActions,
} from '@/components/cases/CaseWorkspaceController';
import { ConfirmedAction } from '@/components/workspace/actions/ConfirmedAction';
import { caseMaintenanceActions } from '@/lib/caseActionEffects';
import {
  actionCopy,
  actionTone,
  advancedTools,
  bindAction,
  decisionRequirements,
  detailActions,
  isAllowed,
  routineCaseActions,
} from './inboxDetailActions';
import {
  matchesWorkspaceActionRequest,
  type WorkspaceRequestTarget,
} from '@/lib/inboxActionReceipts';
import type { ModerationActionRequestSummary } from '@/lib/moderationActionRequestDataAdapter';
import type { WorkspaceItemDetail } from '@/lib/moderationWorkspaceTypes';
import type { WorkspaceActions } from '@/lib/workspaceActionTypes';
import {
  moderationInboxActionSchema,
  type ModerationInboxAction,
  type ModerationInboxItem,
} from '@drasil/contracts';
import { useCallback, useEffect, useMemo, useState } from 'react';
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
function sameQueueSubject(
  item: ModerationInboxItem,
  queueItem: ModerationInboxItem | undefined
): queueItem is ModerationInboxItem {
  return (
    queueItem?.kind === item.kind &&
    queueItem.guildId === item.guildId &&
    queueItem.sourceId === item.sourceId &&
    queueItem.subject.userId === item.subject.userId
  );
}
function subjectPresentation(
  detail: WorkspaceItemDetail,
  queueItem: ModerationInboxItem | undefined
) {
  const { item } = detail;
  const sameSubject = sameQueueSubject(item, queueItem);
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
  const queueAvatar = sameSubject ? queueItem.subject.avatarUrl : null;
  const avatarUrl =
    detail.kind === 'submitted_report'
      ? (queueAvatar ?? item.subject.avatarUrl)
      : (item.subject.avatarUrl ?? queueAvatar);
  return { memberLabel, avatarUrl };
}

function sameActionTarget(left: WorkspaceRequestTarget, right: WorkspaceRequestTarget) {
  return (
    left.recordId === right.recordId &&
    left.kind === right.kind &&
    left.targetUserId === right.targetUserId
  );
}

function actionDisabledReason(waiting: boolean, available: boolean, label: string) {
  return waiting
    ? 'Another decision is pending for this case.'
    : !available
      ? 'This item is no longer pending in the inbox. Review its recorded result.'
      : `${label} is no longer available for this record. Review its current status.`;
}

function cleanupJobFor(
  detail: WorkspaceItemDetail,
  durable: ModerationActionRequestSummary | null
) {
  return detail.kind === 'case' && durable?.messageDeletionJobId
    ? (detail.data.cleanup?.jobs.find((job) => job.id === durable.messageDeletionJobId) ?? null)
    : null;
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
  const { memberLabel, avatarUrl } = subjectPresentation(detail, queueItem);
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
  function renderAction(action: ModerationInboxAction) {
    // Keep an offered action's real target mounted after its queue association disappears.
    // Fresh eligibility still gates submission; a replacement queue row cannot retarget this result.
    const offeredDetail = offered.find((entry) => entry.action === action)?.detail ?? detail;
    const submit = bindAction(offeredDetail, action, actions);
    if (!submit) return null;
    const currentTarget = { ...target, ...requestTarget(detail, action) };
    const actionTarget = { ...target, ...requestTarget(offeredDetail, action) };
    const { label, description } = actionCopy(action, detail);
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
          ...decisionRequirements(detail, action),
          tone: actionTone(action),
          label,
          description,
          disabledReason: actionDisabledReason(waiting, available, label),
          disabled:
            waiting ||
            !available ||
            !isAllowed(detail, action) ||
            !sameActionTarget(actionTarget, currentTarget),
        }}
        durableRequest={durable}
        record={record}
        cleanupJob={cleanupJobFor(detail, durable)}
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
    <InboxReview
      embedded={embedded}
      detail={detail}
      returnHref={returnHref}
      memberLabel={memberLabel}
      avatarUrl={avatarUrl}
      actions={primaryActions.length ? primaryActions.map(renderAction) : null}
    />
  );
}
