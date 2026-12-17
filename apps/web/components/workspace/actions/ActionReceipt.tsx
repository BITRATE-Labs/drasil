import { PersonLink } from '@/components/members/Person';
import {
  deriveWorkspaceActionPresentation,
  type WorkspaceActionPresentationInput,
} from '@/lib/workspaceActionPresentation';
import { WorkspaceIcon } from '../WorkspaceIcon';
import type { WorkspaceConfirmedActionId } from '@/lib/workspaceActionTypes';
import styles from './Actions.module.css';
import { Timestamp } from '../Timestamp';
import { workspaceRequestReceipt } from '@/lib/inboxActionState';

export interface ActionReceiptProps extends WorkspaceActionPresentationInput {
  readonly guildId: string;
  readonly historicalCompletion?: boolean;
  readonly actionId?: WorkspaceConfirmedActionId;
  readonly submitting?: boolean;
}
interface DecisionCopy {
  sending: string;
  queued: string;
  processing: string;
  status: string;
  completed: string;
}
const banCopy = {
  sending: 'Requesting ban…',
  queued: 'Ban queued',
  processing: 'Banning member…',
  status: 'banned',
  completed: 'Member banned.',
};
const decisions: Partial<Record<WorkspaceConfirmedActionId, DecisionCopy>> = {
  ban_user: banCopy,
  ban_by_id: banCopy,
  kick_user: {
    sending: 'Requesting kick…',
    queued: 'Kick queued',
    processing: 'Removing member…',
    status: 'kicked',
    completed: 'Member kicked.',
  },
  verify_user: {
    sending: 'Requesting verification…',
    queued: 'Verification queued',
    processing: 'Verifying member…',
    status: 'verified',
    completed: 'Member verified. This case is closed.',
  },
  close_no_action: {
    sending: 'Requesting closure…',
    queued: 'Closure queued',
    processing: 'Closing case…',
    status: 'closed_no_action',
    completed: 'Case closed without verification.',
  },
};
type Presentation = ReturnType<typeof deriveWorkspaceActionPresentation>;

function receiptIdentity(input: ActionReceiptProps) {
  const request = input.durableRequest;
  const requestId = request?.id ?? workspaceRequestReceipt(input.localResult)?.id;
  const ban = request?.observedBanResult;
  const operationId = ban && 'operationId' in ban ? ban.operationId : null;
  const actor =
    request?.actorUserId ??
    (input.localResult?.kind === 'report_closure' ? input.localResult.result.actor.id : null);
  const showDetails = Boolean(requestId || operationId || actor || request);
  return { request, requestId, ban, operationId, actor, showDetails };
}

function receiptDecision(input: ActionReceiptProps, presentation: Presentation) {
  const request = input.durableRequest;
  const decision = input.actionId ? decisions[input.actionId] : undefined;
  const pending = input.submitting || presentation.kind === 'pending';
  const completed = presentation.kind === 'completed' && !pending;
  const status = request?.status ?? workspaceRequestReceipt(input.localResult)?.status;
  const confirmed =
    decision &&
    completed &&
    request?.status === 'completed' &&
    input.record &&
    'caseKind' in input.record &&
    request.verificationEventId === input.record.id &&
    input.record.status === decision.status;
  return { decision, pending, completed, status, confirmed };
}

function receiptMessage(
  input: ActionReceiptProps,
  presentation: Presentation,
  state: ReturnType<typeof receiptDecision>
) {
  const { decision, pending, completed, status, confirmed } = state;
  let message = presentation.message;
  if (input.submitting) message = decision?.sending ?? 'Submitting…';
  else if (decision && pending)
    message = status === 'processing' ? decision.processing : decision.queued;
  else if (confirmed && decision) message = decision.completed;
  else if (input.historicalCompletion && completed) {
    if (input.actionId === 'refresh_notification') message = 'Discord alert updated for this case.';
    else if (input.actionId === 'repair_thread') message = 'Thread repair completed for this case.';
    else message = 'Already completed for this case.';
  }
  return message;
}

function renderAuditDetails(
  input: ActionReceiptProps,
  identity: ReturnType<typeof receiptIdentity>
) {
  const { request, requestId, operationId, actor } = identity;
  return (
    <>
      {requestId ? (
        <p>
          <a
            href={`/admin/guild/${encodeURIComponent(input.guildId)}/operations?request=${encodeURIComponent(requestId)}#request-${encodeURIComponent(requestId)}`}
          >
            Request {requestId}
          </a>
        </p>
      ) : null}
      {operationId ? <p>Operation {operationId}</p> : null}
      {actor ? (
        <p>
          Requested by <PersonLink userId={actor} guildId={input.guildId} />
        </p>
      ) : null}
      {request ? (
        <p>
          <Timestamp prefix="Requested" value={request.requestedAt} />
          <br />
          <Timestamp
            prefix={request.completedAt ? 'Completed' : request.failedAt ? 'Failed' : 'Updated'}
            value={request.completedAt ?? request.failedAt ?? request.updatedAt}
          />
        </p>
      ) : null}
    </>
  );
}
export function ActionReceipt(input: ActionReceiptProps) {
  const presentation = deriveWorkspaceActionPresentation(input);
  if (!input.submitting && presentation.kind === 'idle') return null;
  const identity = receiptIdentity(input);
  const { request, ban, showDetails } = identity;
  const state = receiptDecision(input, presentation);
  const { decision, pending, completed } = state;
  const message = receiptMessage(input, presentation, state);
  const details = renderAuditDetails(input, identity);
  const renderCompletion = () =>
    input.historicalCompletion &&
    completed && (
      <span className="muted">
        {request?.completedAt && (
          <>
            <Timestamp compact value={request.completedAt} /> ·{' '}
          </>
        )}
        Once per case from the dashboard
      </span>
    );

  const renderFollowUp = () =>
    !input.submitting && request?.resultSummary ? (
      <p className={styles.followUp}>{request.resultSummary}</p>
    ) : !input.submitting && ban?.status === 'ban_outcome_unknown' ? (
      <p className={styles.followUp}>
        Use /review-report-ban operation:{ban.operationId} reason:&lt;review reason&gt; if no
        current ban exists.
      </p>
    ) : null;
  return (
    <div
      role="status"
      aria-live="polite"
      className={styles.receipt}
      data-kind={pending ? 'pending' : presentation.kind}
      data-decision-running={decision && pending ? 'true' : undefined}
    >
      <p className={styles.outcome}>
        <WorkspaceIcon name={pending ? 'saving' : completed ? 'check' : 'warn'} size={17} />
        {message}
      </p>
      {renderCompletion()}
      {!input.submitting && showDetails && (
        <details className={styles.audit}>
          <summary>Request details</summary>
          {details}
        </details>
      )}
      {renderFollowUp()}
    </div>
  );
}
