'use client';

import { submitWorkspaceCaseAction } from '@/app/admin/guild/[guildId]/cases/actions';
import {
  banCaseUserWithMessageCleanup,
  executeCaseMessageCleanup,
  previewCaseMessageCleanup,
} from '@/app/admin/guild/[guildId]/cases/messageCleanupActions';
import {
  submitWorkspaceAttentionAction,
  submitWorkspaceObservedAction,
  submitWorkspaceStaffReviewAction,
} from '@/app/admin/guild/[guildId]/inbox/actions';
import { submitWorkspaceReportAction } from '@/app/admin/guild/[guildId]/reports/actions';
import { InboxActionRequestPollingProvider } from '@/components/inbox/InboxActionRequestPoller';
import { InboxItemDetail, matchingInboxRequests } from '@/components/inbox/InboxItemDetail';
import { InboxWorkspace } from '@/components/inbox/InboxWorkspace';
import type { InboxLocation } from '@/lib/inboxLocation';
import {
  workspaceItemDetailSchema,
  type WorkspaceItemDetail,
} from '@/lib/moderationWorkspaceTypes';
import type { CaseSummary, ModerationInboxItem } from '@drasil/contracts';
import { useCallback } from 'react';
import type { StaffReviewEntry } from '@/lib/staffReviewInbox';
import { workspaceResponseError } from '@/lib/workspaceReadFailure';

const actions = {
  caseAction: submitWorkspaceCaseAction,
  reportAction: submitWorkspaceReportAction,
  attentionAction: submitWorkspaceAttentionAction,
  observedAction: submitWorkspaceObservedAction,
  staffReviewAction: submitWorkspaceStaffReviewAction,
};
const cleanupActions = {
  preview: previewCaseMessageCleanup,
  execute: executeCaseMessageCleanup,
  ban: banCaseUserWithMessageCleanup,
};

export function ModerationInboxRoute({
  guildId,
  guildName,
  items,
  parkedCases,
  staffReviews,
  initialLocation,
}: {
  readonly guildId: string;
  readonly guildName: string;
  readonly items: readonly ModerationInboxItem[];
  readonly parkedCases: readonly CaseSummary[];
  readonly staffReviews: readonly StaffReviewEntry[];
  readonly initialLocation: InboxLocation;
}) {
  const loadDetail = useCallback(
    async (itemId: string, signal: AbortSignal) => {
      const response = await fetch(
        `/api/admin/guild/${encodeURIComponent(guildId)}/inbox/${encodeURIComponent(itemId)}`,
        { cache: 'no-store', signal }
      );
      if (!response.ok) throw await workspaceResponseError(response);
      return workspaceItemDetailSchema.parse(await response.json());
    },
    [guildId]
  );
  return (
    <InboxWorkspace
      guildId={guildId}
      guildName={guildName}
      items={items}
      parkedCases={parkedCases}
      staffReviews={staffReviews}
      initialLocation={initialLocation}
      loadDetail={loadDetail}
      actions={actions}
      cleanupActions={cleanupActions}
    />
  );
}

export function ModerationRecordRoute({
  guildName,
  detail,
  loadedAt,
  returnHref,
}: {
  readonly guildName: string;
  readonly detail: WorkspaceItemDetail;
  readonly loadedAt: string;
  readonly returnHref: string;
}) {
  return (
    <InboxActionRequestPollingProvider enabled serverRequests={matchingInboxRequests(detail)}>
      <InboxItemDetail
        guildName={guildName}
        detail={detail}
        loadedAt={loadedAt}
        returnHref={returnHref}
        trackedRequestId={null}
        onTrackedRequest={() => undefined}
        actions={actions}
        cleanupActions={cleanupActions}
      />
    </InboxActionRequestPollingProvider>
  );
}
