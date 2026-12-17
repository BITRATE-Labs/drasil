'use client';

import type { ReactNode } from 'react';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import type { CaseWorkspaceData } from '@/lib/moderationWorkspaceTypes';
import type { WorkspaceActions, WorkspaceMutation } from '@/lib/workspaceActionTypes';
import { findAccountQuarantineActionRequests } from '@/lib/inboxActionReceipts';
import { filterCaseKindActions } from '@/lib/caseActionEligibility';
import { MessageCleanupPanel } from './MessageCleanupPanel';
import type { CaseMessageCleanupIntegration } from './caseToolBindings';
import { BrowserSecurityPanel } from './BrowserSecurityPanel';
import { AccountQuarantinePanel } from './AccountQuarantinePanel';
import styles from './CaseTools.module.css';

// Keep a collapsed panel closed when polling delivers a result.
function outstandingRequest(requests: CaseWorkspaceData['requests']): string {
  if (requests.some(({ status }) => status === 'queued' || status === 'processing'))
    return 'Request pending';
  // Newest first. A successful retry clears only its own tool's failure.
  const seen = new Set<string>();
  for (const { actionType, status } of requests) {
    if (seen.has(actionType)) continue;
    if (status === 'failed') return 'Request failed';
    seen.add(actionType);
  }
  return '';
}

export interface CaseToolsProps {
  readonly data: CaseWorkspaceData;
  readonly actions: WorkspaceActions;
  readonly returnHref: string;
  readonly children?: ReactNode;
  readonly advanced?: ReactNode;
  readonly cleanup?: CaseMessageCleanupIntegration;
  readonly collapsible?: boolean;
}
function caseToolRequests(
  data: CaseWorkspaceData,
  cleanup: CaseMessageCleanupIntegration | undefined
) {
  const { detail } = data;
  const requests = findAccountQuarantineActionRequests(
    data.requests.filter((request) => request.targetUserId === detail.userId),
    detail.id
  );
  const ownRequests = findAccountQuarantineActionRequests(
    data.requests.filter(
      (request) =>
        request.targetUserId === detail.userId && request.actorUserId === data.actorUserId
    ),
    detail.id
  );
  const scopedRequests = data.requests.filter(
    (request) =>
      request.guildId === detail.guildId &&
      request.verificationEventId === detail.id &&
      request.targetUserId === detail.userId
  );
  const toolRequests = scopedRequests.filter((request) =>
    [
      'preview_account_quarantine',
      'quarantine_compromised_account',
      'request_captcha_challenge',
      'retry_captcha_challenge',
      'bypass_captcha_challenge',
      'preview_case_message_deletion',
      'execute_case_message_deletion',
      'ban_case_user_with_message_cleanup',
      'reopen_case',
      'sync_existing_ban',
      'ban_case_user_by_id',
    ].includes(request.actionType)
  );
  const relevant =
    detail.caseKind === 'compromised_account' ||
    !!detail.captchaChallenge ||
    !!cleanup?.deleteOnlyJob ||
    !!cleanup?.combinedJob ||
    toolRequests.length > 0;
  return { requests, ownRequests, scopedRequests, toolRequests, relevant };
}

function toolStatus(
  scopedRequests: CaseWorkspaceData['requests'],
  toolRequests: CaseWorkspaceData['requests']
) {
  const toolSummary =
    outstandingRequest(toolRequests) || (toolRequests.length ? 'Request complete' : '');
  const repairs = scopedRequests.filter((request) =>
    ['refresh_case_notification', 'repair_active_case'].includes(request.actionType)
  );
  const activeRepair = outstandingRequest(repairs);
  const completedRepairs = new Set(
    repairs.filter((request) => request.status === 'completed').map((request) => request.actionType)
  );
  const summary = [
    completedRepairs.has('refresh_case_notification') && 'Alert updated',
    completedRepairs.has('repair_active_case') && 'Thread updated',
  ]
    .filter(Boolean)
    .join(' · ');
  return { toolSummary, activeRepair, summary };
}
export function CaseTools({
  data,
  actions,
  returnHref,
  children,
  advanced,
  cleanup,
  collapsible = false,
}: CaseToolsProps) {
  const { detail } = data;
  const caseActions = filterCaseKindActions(detail, detail.allowedActions);
  const quarantine: WorkspaceMutation = (form) => {
    form.set('returnTo', returnHref);
    return actions.caseAction(
      { guildId: detail.guildId, caseId: detail.id, action: 'quarantine_compromised_account' },
      form
    );
  };
  const release: WorkspaceMutation = (form) => {
    form.set('returnTo', returnHref);
    return actions.caseAction(
      { guildId: detail.guildId, caseId: detail.id, action: 'verify_user' },
      form
    );
  };
  const { requests, ownRequests, scopedRequests, toolRequests, relevant } = caseToolRequests(
    data,
    cleanup
  );
  const routine = (
    <div className={styles.panels}>
      {detail.caseKind === 'compromised_account' ||
      caseActions.includes('quarantine_compromised_account') ? (
        <AccountQuarantinePanel
          key={`${detail.guildId}:${detail.id}:${detail.userId}`}
          data={data}
          requests={{
            execute: requests.execute,
            preview: ownRequests.preview ?? requests.preview,
          }}
          policy={data.policy}
          submissions={{ preview: quarantine, execute: quarantine, release }}
        />
      ) : null}
      <BrowserSecurityPanel
        key={`security:${detail.guildId}:${detail.id}:${detail.userId}`}
        detail={detail}
        configuration={data.securityCheckConfiguration}
        policy={data.policy}
        requests={data.requests}
        loadedAt={data.loadedAt}
        returnHref={returnHref}
        submissions={{
          issue: (form) =>
            actions.caseAction(
              { guildId: detail.guildId, caseId: detail.id, action: 'challenge_user' },
              form
            ),
          retry: (form) =>
            actions.caseAction(
              { guildId: detail.guildId, caseId: detail.id, action: 'retry_captcha' },
              form
            ),
          bypass: (form) =>
            actions.caseAction(
              { guildId: detail.guildId, caseId: detail.id, action: 'bypass_captcha' },
              form
            ),
        }}
      />
      {cleanup &&
      cleanup.workspace.guildId === detail.guildId &&
      cleanup.workspace.verificationEventId === detail.id &&
      cleanup.workspace.targetUserId === detail.userId ? (
        <MessageCleanupPanel
          integration={{
            ...cleanup,
            loadedAt: data.loadedAt,
            requests: data.requests,
            returnHref,
          }}
          policy={data.policy}
        />
      ) : null}
      {children}
    </div>
  );
  if (!collapsible)
    return (
      <div className={styles.tools}>
        {routine}
        {advanced}
      </div>
    );

  // Keep the panels mounted so a draft, receipt or running poll survives collapse.
  const { toolSummary, activeRepair, summary } = toolStatus(scopedRequests, toolRequests);
  return (
    <Accordion
      className={styles.tools}
      multiple
      keepMounted
      defaultValue={[
        ...(relevant ? ['routine'] : []),
        ...(activeRepair && advanced ? ['advanced'] : []),
      ]}
    >
      <AccordionItem value="routine">
        <AccordionTrigger className={styles.trigger}>
          <WorkspaceIcon name="tools" size={17} /> Case tools
          <span className={styles.outcome} aria-live="polite">
            {toolSummary}
          </span>
        </AccordionTrigger>
        <AccordionContent>{routine}</AccordionContent>
      </AccordionItem>
      {advanced && (
        <AccordionItem value="advanced">
          <AccordionTrigger className={styles.trigger}>
            <WorkspaceIcon name="repair" size={17} /> Advanced
            <span className={styles.outcome} aria-live="polite">
              {activeRepair || summary}
            </span>
          </AccordionTrigger>
          <AccordionContent>{advanced}</AccordionContent>
        </AccordionItem>
      )}
    </Accordion>
  );
}
