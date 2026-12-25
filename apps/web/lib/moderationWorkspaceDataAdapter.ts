import {
  readAutomaticModerationResponse,
  formatAutomaticModerationResponse,
} from '@drasil/application';
import { detectionSignal } from './casePresentation';
import { workspaceDecisionProof } from './workspaceDecision';
import { filterCaseKindActions } from './caseActionEligibility';
import { caseConversationSources, reportConversationSources } from './conversationTypes';
import { readAttentionReply } from './conversationDataAdapter';
import { z } from 'zod';
import {
  getEffectiveCaptchaMethod,
  getCaptchaMethodRevision,
  hasAuthority,
  hasStaffAuthority,
  readCasePolicy,
  MODERATION_PERMISSIONS,
  BAN_MEMBERS,
  KICK_MEMBERS,
  ADMINISTRATOR,
  type AuthorityFacts,
} from '@drasil/application';
import {
  memberProfileDetectionSchema,
  reportIntakeStatusLabel,
  moderationInboxItemSchema,
  type ModerationInboxItem,
  type ReportAttentionRecord,
  type ModerationInboxAction,
  type ReportDetail,
  type MemberProfileDetection,
} from '@drasil/contracts';
import { createActiveCaseDataAdapter } from './activeCaseDataAdapter';
import {
  createReportDetailDataAdapter,
  loadReportAttentionRecord,
} from './reportDetailDataAdapter';
import { createReportQueueDataAdapter } from './reportQueueDataAdapter';
import { createMemberProfileDataAdapter, parseDetectionRow } from './memberProfileDataAdapter';
import {
  createModerationActionRequestDataAdapter,
  type ModerationActionRequestSummary,
} from './moderationActionRequestDataAdapter';
import { createMessageCleanupDataAdapter } from './messageCleanupDataAdapter';
import { createModerationAttentionDataAdapter } from './moderationAttentionDataAdapter';
import {
  caseSummaryToInboxItem,
  reportQueueItemToInboxItem,
  automaticResponseStatus,
} from './moderationInboxDataAdapter';

import {
  readCaseLinks,
  caseOpening,
  caseProtocolSource,
  recoveryItems,
  matchingCleanup,
  linkedCaseReport,
} from './moderationCaseLinks';

import { getPostgresPool } from './setupDataAdapter';
import {
  caseWorkspaceDataSchema,
  workspaceItemDetailSchema,
  responseReviewClosureSchema,
  type CaseWorkspaceData,
  type WorkspaceItemDetail,
  type WorkspaceActionPolicy,
} from './moderationWorkspaceTypes';

/** Request-scoped authenticated actor facts. The factory rejects reads outside this guild. */

export type ModerationWorkspaceReadActor = AuthorityFacts;
export interface ModerationWorkspaceDataAdapter {
  getInboxItemDetail(input: {
    guildId: string;
    itemId: string;
  }): Promise<WorkspaceItemDetail | null>;
  getCaseWorkspaceData(input: {
    guildId: string;
    caseId: string;
  }): Promise<CaseWorkspaceData | null>;
}
const settingsSchema = z
  .object({
    case_responder_role_ids: z.array(z.string()).default([]),
    observed_action_kick_enabled: z.boolean().default(false),
  })
  .passthrough();
const readActions = new Set<ModerationInboxAction>([
  'view_case',
  'view_report',
  'view_history',
  'open_discord',
]);

export function createModerationWorkspaceDataAdapter(
  actor: ModerationWorkspaceReadActor
): ModerationWorkspaceDataAdapter {
  const cases = createActiveCaseDataAdapter();
  const reports = createReportDetailDataAdapter();
  const requests = createModerationActionRequestDataAdapter();
  const cleanup = createMessageCleanupDataAdapter();
  const inScope = (guildId: string): boolean =>
    actor.present && actor.guildId === guildId && actor.userId.length > 0;
  let loadedSettings: Promise<z.infer<typeof settingsSchema> | null> | undefined;
  function settings(): Promise<z.infer<typeof settingsSchema> | null> {
    loadedSettings ??= getPostgresPool()
      .query<{ settings: unknown }>('select settings from servers where guild_id = $1 limit 1', [
        actor.guildId,
      ])
      .then((result) =>
        result.rows[0] ? settingsSchema.parse(result.rows[0].settings ?? {}) : null
      );
    return loadedSettings;
  }
  async function policy(
    item: ModerationInboxItem,
    caseRevision?: number
  ): Promise<WorkspaceActionPolicy> {
    const rawSettings = (await settings()) ?? settingsSchema.parse({});
    const current = readCasePolicy(rawSettings);
    const moderate = hasAuthority(actor, MODERATION_PERMISSIONS);
    const reportReview = hasStaffAuthority(actor, rawSettings.case_responder_role_ids);
    const canQueueCaseActions = cases.canQueueCaseActions();
    const canOpenReportCases =
      moderate && createReportQueueDataAdapter().canOpenSubmittedReportCase();

    function allowsRemoval(action: ModerationInboxAction) {
      if (action === 'kick_user')
        return (
          canQueueCaseActions &&
          hasAuthority(actor, KICK_MEMBERS) &&
          (item.kind === 'observed_alert'
            ? rawSettings.observed_action_kick_enabled
            : current.moderatorKickActionEnabled)
        );
      return (
        canQueueCaseActions &&
        hasAuthority(actor, BAN_MEMBERS) &&
        (action === 'sync_existing_ban' || current.moderatorBanActionEnabled)
      );
    }
    const allowedActions = item.allowedActions.filter((action) => {
      if (readActions.has(action)) return true;
      if (
        action === 'kick_user' ||
        action === 'ban_user' ||
        action === 'ban_by_id' ||
        action === 'sync_existing_ban'
      )
        return allowsRemoval(action);

      if (action === 'open_case') return canOpenReportCases;
      if (
        item.kind === 'submitted_report' &&
        ['mark_actioned', 'dismiss_no_action', 'mark_false_positive'].includes(action)
      )
        return reportReview;
      if (action === 'acknowledge') return moderate;
      if (action === 'refresh_notification') return canQueueCaseActions && hasAuthority(actor, 0n);
      return canQueueCaseActions && moderate;
    });
    const decisionProofs: NonNullable<WorkspaceActionPolicy['decisionProofs']> = {};
    const targetUserId = item.subject.userId;
    if (
      targetUserId &&
      ((item.kind === 'case' && caseRevision !== undefined) ||
        item.kind === 'submitted_report' ||
        item.kind === 'observed_alert')
    ) {
      for (const action of allowedActions) {
        if (action === 'ban_user' || action === 'kick_user' || action === 'ban_by_id') {
          decisionProofs[action] = workspaceDecisionProof({
            guildId: item.guildId,
            actorId: actor.userId,
            kind: item.kind,
            recordId: item.sourceId,
            targetUserId,
            action,
            caseRevision,
          });
        }
      }
    }
    return {
      allowedActions,
      ...(Object.keys(decisionProofs).length ? { decisionProofs } : {}),
      canQueueCaseActions:
        canQueueCaseActions &&
        hasAuthority(actor, MODERATION_PERMISSIONS | KICK_MEMBERS | BAN_MEMBERS),
      canOpenReportCases,
      canManageCleanup: hasAuthority(actor, ADMINISTRATOR),
      kickReasonRequired: current.moderatorKickActionRequiresReason,
      banReasonRequired: current.moderatorBanActionRequiresReason,
    };
  }
  async function selectedRequests(
    input: RequestSelection
  ): Promise<ModerationActionRequestSummary[]> {
    const detectionIds = input.detectionIds ?? (input.detectionId ? [input.detectionId] : []);
    const result = await getPostgresPool().query<{ id: string }>(
      `select id::text from moderation_action_requests where server_id = $1 and
        (($2::text is not null and verification_event_id::text = $2) or
         ($3::text is not null and report_intake_id::text = $3) or
         (detection_event_id::text = any($4::text[]))) order by requested_at desc`,
      [input.guildId, input.caseId ?? null, input.reportId ?? null, detectionIds]
    );
    const loaded = await Promise.all(
      result.rows.map((row) => requests.getRequest(input.guildId, row.id))
    );
    return filterSelectedRequests(loaded, input);
  }

  async function loadCaseContext(guildId: string, caseId: string) {
    const [initialDetail, linkage] = await Promise.all([
      cases.getCaseDetail(guildId, caseId),

      readCaseLinks(guildId, caseId),
    ]);
    if (!initialDetail || initialDetail.guildId !== guildId || initialDetail.id !== caseId)
      return null;
    const linked = linkage.rows.find((row) => row.report_id) ?? linkage.rows[0];
    const matchingRequests = await selectedRequests({
      guildId,
      userId: initialDetail.userId,
      caseId,
      reportId: linked?.report_id ?? undefined,
      detectionIds: linkage.rows.flatMap((row) => (row.detection_id ? [row.detection_id] : [])),
    });
    // A worker can finish between the first case read and the request read.
    // Capture requests once, then read their terminal effects before dependent data.
    const detail = hasTerminalRequests(matchingRequests)
      ? await cases.getCaseDetail(guildId, caseId)
      : initialDetail;
    if (
      !detail ||
      detail.guildId !== initialDetail.guildId ||
      detail.id !== initialDetail.id ||
      detail.userId !== initialDetail.userId
    )
      return null;

    return { detail, matchingRequests, linked, linkage };
  }

  async function getCaseWorkspaceData({
    guildId,
    caseId,
  }: {
    guildId: string;
    caseId: string;
  }): Promise<CaseWorkspaceData | null> {
    if (!inScope(guildId)) return null;

    const context = await loadCaseContext(guildId, caseId);
    if (!context) return null;
    const { detail, matchingRequests, linked, linkage } = context;

    const effectivePolicy = await policy(caseSummaryToInboxItem(detail), detail.caseRevision);

    const recoveryAttention = await recoveryItems(guildId, caseId, detail);

    const [report, member, workspace] = await Promise.all([
      linked?.report_id ? reports.getReportDetail(guildId, linked.report_id) : null,
      createMemberProfileDataAdapter().getMemberProfile(guildId, detail.userId),
      effectivePolicy.canManageCleanup ? cleanup.getCaseWorkspace(guildId, caseId) : null,
    ]);

    const cleanupData = await matchingCleanup(cleanup, workspace, guildId, caseId, detail.userId);
    const matchingReport = linkedCaseReport(
      report,
      linked?.report_id,
      guildId,
      caseId,
      detail.userId
    );

    const configured = await settings();

    return caseWorkspaceDataSchema.parse({
      opening: caseOpening(linkage.rows, matchingReport),
      protocolSource: caseProtocolSource(linked),
      staffReview: detail.staffReview,

      securityCheckConfiguration: configured
        ? {
            method: getEffectiveCaptchaMethod(configured),
            methodRevision: getCaptchaMethodRevision(configured),
          }
        : null,
      detail: { ...detail, allowedActions: filterCaseKindActions(detail, detail.allowedActions) },
      actorUserId: actor.userId,
      recoveryAttention,
      conversationSources: [
        ...caseConversationSources(detail),
        ...(matchingReport ? reportConversationSources(matchingReport) : []),
      ],
      policy: effectivePolicy,
      loadedAt: new Date().toISOString(),
      report: matchingReport,
      membership:
        member && member.guildId === guildId && member.userId === detail.userId
          ? member.membership
          : null,
      requests: matchingRequests,

      cleanup: cleanupData,
    });
  }

  function earlyReportSubject(intake: ReportAttentionRecord) {
    return {
      userId: intake.targetUserId,
      displayLabel:
        intake.targetDisplayName ??
        (intake.targetUserId ? `Target ${intake.targetUserId}` : 'Target not confirmed'),
      secondaryLabel: `Reporter ${intake.reporterDisplayName ?? intake.reporterId}`,
      avatarUrl: intake.targetAvatarUrl ?? null,
    };
  }
  function earlyReportStatus(intake: ReportAttentionRecord, needsAttention: boolean) {
    if (intake.statusLabel != null) return intake.statusLabel;
    if (intake.identityReview || intake.status === 'needs_admin_confirmation' || !needsAttention)
      return reportIntakeStatusLabel(intake.status);
    return 'needs attention';
  }
  function earlyReportItem(
    intake: ReportAttentionRecord,
    attention: Extract<WorkspaceItemDetail, { kind: 'report_attention' }> | null,
    guildId: string,
    reportId: string
  ) {
    return moderationInboxItemSchema.parse({
      id: `report:${intake.id}`,
      guildId: intake.guildId,
      kind: 'report_attention',
      sourceId: intake.id,
      queueItemId: attention?.item.queueItemId ?? null,
      sourceMetadata: attention?.item.sourceMetadata,
      subject: earlyReportSubject(intake),
      title: 'Report',
      summary: intake.summary,
      summarySource: intake.summarySource,
      statusLabel: earlyReportStatus(intake, !!attention),
      signalLabel: null,
      createdAt: intake.createdAt,
      updatedAt: intake.updatedAt,
      stale: attention?.item.stale ?? false,
      staleHours: attention?.item.staleHours ?? 0,
      detailHref: `/admin/guild/${encodeURIComponent(guildId)}/reports/${encodeURIComponent(reportId)}`,
      links: intake.reportThreadUrl
        ? [{ label: 'Report thread', url: intake.reportThreadUrl }]
        : [],
      allowedActions:
        attention?.item.allowedActions ?? (intake.reportThreadUrl ? ['open_discord'] : []),
    });
  }

  async function getEarlyReportDetail(
    guildId: string,
    reportId: string
  ): Promise<WorkspaceItemDetail | null> {
    const intake = await loadReportAttentionRecord(guildId, reportId);
    if (!intake) return null;
    const result = await getPostgresPool().query<{ id: string }>(
      "select id::text from moderation_queue_items where server_id=$1 and report_intake_id::text=$2 and item_type='report_thread_attention' and not attention_cleanup_pending order by updated_at desc nulls last, id limit 1",
      [guildId, reportId]
    );
    const selected = result.rows[0]
      ? await getInboxItemDetail({ guildId, itemId: `queue:${result.rows[0].id}` })
      : null;
    const attention =
      selected?.kind === 'report_attention' && selected.intake.id === reportId ? selected : null;

    const item = earlyReportItem(intake, attention, guildId, reportId);

    const effectivePolicy = await policy(item);
    return workspaceItemDetailSchema.parse({
      kind: 'report_attention',
      item: { ...item, allowedActions: effectivePolicy.allowedActions },
      policy: effectivePolicy,
      intake,
      reply: attention?.reply ?? { kind: 'unavailable', sourceUrl: intake.reportThreadUrl },
    });
  }
  async function getSubmittedReportDetail(
    guildId: string,
    id: string
  ): Promise<WorkspaceItemDetail | null> {
    const initial = await reports.getReportDetail(guildId, id);
    if (!initial) return getEarlyReportDetail(guildId, id);
    if (initial.guildId !== guildId || initial.id !== id) return null;
    const captured = await selectedRequests(reportRequestSelection(initial));
    const report = hasTerminalRequests(captured)
      ? await reports.getReportDetail(guildId, id)
      : initial;
    if (
      !report ||
      report.guildId !== guildId ||
      report.id !== id ||
      report.targetUserId !== initial.targetUserId
    )
      return null;
    const item = reportItem(report);
    const effectivePolicy = await policy(item);
    return workspaceItemDetailSchema.parse({
      kind: 'submitted_report',
      conversationSources: reportConversationSources(report),
      item: { ...item, allowedActions: effectivePolicy.allowedActions },
      policy: effectivePolicy,
      report,
      requests: filterSelectedRequests(captured, reportRequestSelection(report)),
    });
  }
  async function detectionRequestSelection(
    guildId: string,
    row: WorkspaceDetectionRow
  ): Promise<RequestSelection> {
    const reportReference = z
      .object({ reportIntakeId: z.string().optional() })
      .passthrough()
      .safeParse(row.metadata);
    const reportId = reportReference.success ? reportReference.data.reportIntakeId : undefined;
    const report = reportId ? await reports.getReportDetail(guildId, reportId) : null;
    const matchingReportId =
      report?.guildId === guildId &&
      report.id === reportId &&
      report.targetUserId === row.user_id &&
      report.latestDetectionId === row.id
        ? report.id
        : undefined;
    return {
      guildId,
      userId: row.user_id,
      detectionId: row.id,
      caseId: row.latest_verification_event_id ?? undefined,
      reportId: matchingReportId,
    };
  }

  async function includeAutomaticResponse(
    guildId: string,
    id: string,
    item: ModerationInboxItem,
    detection: MemberProfileDetection,
    projected: NonNullable<ReturnType<typeof readAutomaticModerationResponse>>
  ) {
    const queue = await getPostgresPool().query<{ id: string; metadata: unknown }>(
      `select id, metadata from moderation_queue_items where server_id = $1 and detection_event_id = $2 and item_type = 'observed_alert_mirror' limit 1`,
      [guildId, id]
    );
    if (detection.latestCaseId)
      item.links.push({
        label: 'Linked case',
        url: `/admin/guild/${guildId}/cases/${detection.latestCaseId}`,
      });
    item.title = 'Automatic response needs review';
    item.summary = formatAutomaticModerationResponse(projected);
    item.statusLabel = automaticResponseStatus(projected);
    item.queueItemId = queue.rows[0]?.id ?? null;
    item.allowedActions = [
      'view_history',
      ...(projected.attention !== 'resolved' && projected.caseId === null
        ? projected.action === 'kick'
          ? ['dismiss_no_action' as const]
          : ([
              'open_case',
              'dismiss_no_action',
              'mark_false_positive',
              'kick_user',
              'ban_user',
            ] as const)
        : []),
      ...(projected.attention === 'required' && projected.caseId === null && item.queueItemId
        ? ['acknowledge' as const]
        : []),
    ];
  }

  async function getObservedDetail(
    guildId: string,
    id: string
  ): Promise<WorkspaceItemDetail | null> {
    const initial = await readWorkspaceDetection(guildId, id);
    if (!initial) return null;
    const selection = await detectionRequestSelection(guildId, initial);
    const captured = await selectedRequests(selection);
    const terminal = hasTerminalRequests(captured);
    const row = terminal ? await readWorkspaceDetection(guildId, id) : initial;
    if (!row || row.user_id !== initial.user_id) return null;
    const freshSelection = terminal ? await detectionRequestSelection(guildId, row) : selection;
    const detection = memberProfileDetectionSchema.parse(parseDetectionRow(guildId, row));
    const observedState = z
      .object({
        observed_action: z.string().nullable().optional(),
        observed_action_at: z.string().datetime().nullable().optional().catch(null),
      })
      .passthrough()
      .safeParse(row.metadata);
    const item = detectionItem(
      guildId,
      row.user_id,
      detection,
      observedState.success ? observedState.data : {}
    );
    const response = readAutomaticModerationResponse(row.metadata);
    const metadata = observedState.success ? observedState.data : {};
    const reviewClosure = responseReviewClosureSchema.safeParse({
      actorId: metadata.automatic_response_resolved_by,
      closedAt: metadata.automatic_response_resolved_at,
    });

    if (response) await includeAutomaticResponse(guildId, id, item, detection, response);

    const effectivePolicy = await policy(item);
    return workspaceItemDetailSchema.parse({
      kind: 'observed_alert',
      ...(response ? { automaticResponse: response } : {}),
      ...(response && reviewClosure.success ? { reviewClosure: reviewClosure.data } : {}),
      item: { ...item, allowedActions: effectivePolicy.allowedActions },
      policy: effectivePolicy,
      detection,
      requests: filterSelectedRequests(captured, freshSelection),
    });
  }
  async function getInboxItemDetail({
    guildId,
    itemId,
  }: {
    guildId: string;
    itemId: string;
  }): Promise<WorkspaceItemDetail | null> {
    if (!inScope(guildId)) return null;
    const separator = itemId.indexOf(':');
    if (separator < 1 || separator === itemId.length - 1) return null;
    const kind = itemId.slice(0, separator),
      id = itemId.slice(separator + 1);
    if (kind === 'case') {
      const data = await getCaseWorkspaceData({ guildId, caseId: id });
      if (!data) return null;
      const item = {
        ...caseSummaryToInboxItem(data.detail),
        allowedActions: [...data.policy.allowedActions],
      };
      return workspaceItemDetailSchema.parse({ kind: 'case', item, policy: data.policy, data });
    }
    if (kind === 'report') return getSubmittedReportDetail(guildId, id);
    if (kind === 'detection') return getObservedDetail(guildId, id);
    if (kind !== 'queue') return null;

    return getQueueDetail(guildId, id);
  }
  async function getQueueDetail(guildId: string, id: string): Promise<WorkspaceItemDetail | null> {
    const attention = await createModerationAttentionDataAdapter().getAttentionDetail({
      guildId,
      queueItemId: id,
    });
    if (!attention) return null;
    const effectivePolicy = await policy(attention.item);
    const reply =
      attention.item.kind === 'pending_screening'
        ? attention.reply
        : await readAttentionReply({
            guildId,
            actorId: actor.userId,
            channelId: attention.sourceThreadId,
            messageId: attention.latestReplyMessageId,
          });
    const common = {
      item: { ...attention.item, allowedActions: effectivePolicy.allowedActions },
      policy: effectivePolicy,
    };
    switch (attention.item.kind) {
      case 'report_attention':
        return attention.intake
          ? workspaceItemDetailSchema.parse({
              ...common,
              kind: 'report_attention',
              intake: attention.intake,
              reply,
            })
          : null;
      case 'support_attention': {
        const data = attention.caseId
          ? await getCaseWorkspaceData({ guildId, caseId: attention.caseId })
          : null;
        const caseData = data?.detail.userId === attention.item.subject.userId ? data : null;
        return workspaceItemDetailSchema.parse({
          ...common,
          kind: 'support_attention',
          subtype: attention.subtype,
          caseData,
          reply,
        });
      }
      case 'pending_screening':
        return workspaceItemDetailSchema.parse({
          ...common,
          kind: 'pending_screening',

          screening: screeningTimes(attention.item),
        });
      default:
        return null;
    }
  }
  return { getInboxItemDetail, getCaseWorkspaceData };
}

function screeningTimes(item: ModerationInboxItem) {
  return {
    pendingSince: item.sourceMetadata?.pendingSince ?? null,
    thresholdDays: item.sourceMetadata?.thresholdDays ?? null,
    lastCheckedAt: item.sourceMetadata?.lastCheckedAt ?? null,
  };
}

function reportItem(report: ReportDetail): ModerationInboxItem {
  const staleHours = report.updatedAt
    ? Math.max(0, Math.floor((Date.now() - Date.parse(report.updatedAt)) / 3_600_000))
    : 0;
  const item = reportQueueItemToInboxItem({
    ...report,
    evidenceCount: report.evidence.length,
    stale: staleHours >= 24,
    staleHours,
  });
  return {
    ...item,
    subject: {
      ...item.subject,
      secondaryLabel: `Reporter ${report.reporterDisplayName ?? report.reporterId}`,
    },
  };
}
function detectionItem(
  guildId: string,
  userId: string,
  detection: MemberProfileDetection,
  observedState: { observed_action?: string | null; observed_action_at?: string | null }
): ModerationInboxItem {
  const observedAction = observedState.observed_action ?? detection.observedAction;
  const handled = observedAction !== null || detection.latestCaseId !== null;
  const updatedAt =
    observedState.observed_action_at ?? detection.observedActionAt ?? detection.detectedAt;
  const staleHours = updatedAt
    ? Math.max(0, Math.floor((Date.now() - Date.parse(updatedAt)) / 3_600_000))
    : 0;
  return moderationInboxItemSchema.parse({
    id: `detection:${detection.id}`,
    guildId,
    kind: 'observed_alert',
    sourceId: detection.id,
    queueItemId: null,
    subject: { userId, displayLabel: userId, secondaryLabel: null, avatarUrl: null },
    title: 'Observed alert',
    summary: detection.reasons.join(' '),
    statusLabel: observedAction ?? (detection.latestCaseId ? 'case opened' : 'pending'),
    signalLabel:
      detectionSignal(detection.detectionType, detection.confidence) === null
        ? null
        : `${Math.round(detection.confidence * 100)}% confidence`,
    createdAt: detection.detectedAt,
    updatedAt,
    stale: staleHours >= 24,
    staleHours,
    detailHref: null,
    links: detection.sourceMessageUrl
      ? [{ label: 'Source message', url: detection.sourceMessageUrl }]
      : [],
    allowedActions: handled
      ? ['view_history', 'open_discord']
      : [
          'open_case',
          'view_history',
          'dismiss_no_action',
          'mark_false_positive',
          'kick_user',
          'ban_user',
          'open_discord',
        ],
  });
}

interface RequestSelection {
  readonly guildId: string;
  readonly userId: string | null;
  readonly caseId?: string;
  readonly reportId?: string;
  readonly detectionId?: string;
  readonly detectionIds?: readonly string[];
}
function filterSelectedRequests(
  loaded: readonly (ModerationActionRequestSummary | null)[],
  input: RequestSelection
): ModerationActionRequestSummary[] {
  const detectionIds = input.detectionIds ?? (input.detectionId ? [input.detectionId] : []);
  return loaded.filter((request): request is ModerationActionRequestSummary =>
    Boolean(
      request &&
      request.targetUserId === input.userId &&
      (!request.verificationEventId || request.verificationEventId === input.caseId) &&
      (!request.reportIntakeId || request.reportIntakeId === input.reportId) &&
      (!request.detectionEventId || detectionIds.includes(request.detectionEventId)) &&
      ((input.caseId && request.verificationEventId === input.caseId) ||
        (input.reportId && request.reportIntakeId === input.reportId) ||
        (request.detectionEventId && detectionIds.includes(request.detectionEventId)))
    )
  );
}
function hasTerminalRequests(requests: readonly ModerationActionRequestSummary[]): boolean {
  return requests.some((request) => request.status === 'completed' || request.status === 'failed');
}
function reportRequestSelection(report: ReportDetail): RequestSelection {
  return {
    guildId: report.guildId,
    userId: report.targetUserId,
    reportId: report.id,
    caseId: report.latestCaseId ?? undefined,
    detectionId: report.latestDetectionId ?? undefined,
  };
}
type WorkspaceDetectionRow = Parameters<typeof parseDetectionRow>[1] & {
  server_id: string;
  user_id: string;
};
async function readWorkspaceDetection(
  guildId: string,
  id: string
): Promise<WorkspaceDetectionRow | null> {
  const result = await getPostgresPool().query<WorkspaceDetectionRow>(
    `select de.*, linked_case.id as latest_verification_event_id, accounting.action_type as latest_accounting_action_type, accounting.action_at as latest_accounting_action_at
         from detection_events de
         left join verification_events linked_case on linked_case.id = de.latest_verification_event_id and linked_case.server_id = de.server_id and linked_case.user_id = de.user_id
         left join lateral (select action_type::text, action_at from admin_actions where server_id = de.server_id and detection_event_id = de.id and action_type in ('false_positive', 'undo_observed_action') order by action_at desc nulls last limit 1) accounting on true
         where de.server_id = $1 and de.id::text = $2 limit 1`,
    [guildId, id]
  );
  const row = result.rows[0];
  if (!row || row.server_id !== guildId || row.id !== id) return null;
  return row;
}
