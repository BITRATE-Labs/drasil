import { delegatedActor } from '../../testing/delegatedActor';
import { userActionContext } from '../../testing/userActionContext';
import type { AuthorityFacts } from '../authorization';
import type { DelegatedAccess } from '../delegation/access';
import { workflowDefinitions, type HumanCommand } from '../delegation/commands';
import { createDelegatedDirectExecutor } from '../delegation/direct';
import {
  createDelegatedActionService,
  projectHumanOutcome,
  type DelegatedActionService,
} from '../delegation/execution';
import { createHumanIntentResolver } from '../delegation/resolution';
import type {
  DelegationStore,
  ExecutionRecord,
  IntentRecord,
  PublicActionResult,
} from '../delegation/types';
import {
  createStaffReviewActions,
  createStaffReviewIntentResolver,
  isStaffReviewOpen,
  openStaffReviewItems,
  readPriorActivity,
  readStaffReview,
  staffReviewSkipReasons,
  type StaffReviewCaseRecord,
  type StaffReviewCohort,
  type StaffReviewRequestResult,
} from './staffReview';

const CASE_ID = '11111111-1111-4111-8111-111111111111';
const COHORT = 'rollout_closures_access_restored';
const MODERATE = String(1n << 40n);
const marker = {
  requested_at: '2026-12-24T10:00:00.000Z',
  requested_by: 'requester',
  reason: 'rollout_closure_access_restored',
  dismissal_id: 'dismissal',
};
const day = (date: number): string => `2026-12-${String(date).padStart(2, '0')}T00:00:00.000Z`;

describe('staff review marker', () => {
  it.each([
    ['open', { staff_review: marker }, true],
    [
      'reviewed',
      { staff_review: { ...marker, reviewed_at: day(25), reviewed_by: 'reviewer' } },
      false,
    ],
  ])('reads an %s marker', (_name, metadata, open) => {
    const read = readStaffReview(metadata);
    expect(read).toEqual(metadata.staff_review);
    expect(isStaffReviewOpen(read)).toBe(open);
  });

  it.each([
    null,
    undefined,
    'text',
    [],
    {},
    { staff_review: null },
    { staff_review: { ...marker, reason: 'other' } },
    { staff_review: { ...marker, requested_at: 'yesterday' } },
  ])('ignores absent or malformed marker %j', (metadata) => {
    expect(readStaffReview(metadata)).toBeNull();
    expect(isStaffReviewOpen(readStaffReview(metadata))).toBe(false);
  });
});

describe('recorded activity', () => {
  const replied = { support_thread_reminder: { userRespondedAt: day(1) } };
  const activity = (kind: string, date: number): object => ({
    review_activity: { kind, at: day(date) },
  });
  it.each([
    ['none', {}, null, null],
    ['a reply', activity('reply', 3), 'reply', day(3)],
    ['evidence', activity('evidence', 3), 'evidence', day(3)],
    ['a first reply', replied, 'reply', day(1)],
    ['a reply before later evidence', { ...replied, ...activity('evidence', 3) }, 'reply', day(1)],
    ['a reply staff acknowledged', { ...replied, review_activity: null }, 'reply', day(1)],
    ['undated evidence', { subject_evidence_message_ids: ['message'] }, 'evidence', null],
    ['an empty evidence list', { subject_evidence_message_ids: [] }, null, null],
  ])('reads %s', (_name, metadata, priorActivity, priorActivityAt) => {
    expect(readPriorActivity(metadata)).toEqual({ priorActivity, priorActivityAt });
  });

  it('lists newest replies, newest evidence, then the oldest closures, and only open markers', () => {
    const record = (caseId: string, closed: number, metadata: object): StaffReviewCaseRecord => ({
      caseId,
      userId: 'member',
      closedAt: new Date(day(closed)),
      metadata: { staff_review: marker, ...metadata },
    });
    const items = openStaffReviewItems([
      record('quiet-late', 22, {}),
      record('evidence-old', 20, activity('evidence', 9)),
      record('reply-old', 20, activity('reply', 1)),
      record('reviewed', 20, { staff_review: { ...marker, reviewed_at: day(25) } }),
      record('evidence-new', 20, activity('evidence', 19)),
      record('quiet-early', 21, {}),
      record('reply-new', 20, activity('reply', 5)),
    ]);
    expect(items.map((item) => [item.caseId, item.priorActivity])).toEqual([
      ['reply-new', 'reply'],
      ['reply-old', 'reply'],
      ['evidence-new', 'evidence'],
      ['evidence-old', 'evidence'],
      ['quiet-early', null],
      ['quiet-late', null],
    ]);
  });
});

describe('marking reviewed', () => {
  const facts: AuthorityFacts = {
    userId: 'reviewer',
    guildId: 'guild',
    present: true,
    owner: false,
    permissions: MODERATE,
    roleIds: [],
  };
  const context = userActionContext({ userId: 'reviewer', source: 'web' });
  it.each(['reviewed', 'not_open'] as const)('returns %s from the store', async (status) => {
    const markReviewed = jest.fn(async () => status);
    const actions = createStaffReviewActions({
      port: { markReviewed },
      authority: { loadFresh: async () => facts },
    });
    expect(await actions.markReviewed(context, { caseId: CASE_ID })).toEqual({
      kind: 'outcome',
      outcome: { caseId: CASE_ID, status },
    });
    expect(markReviewed).toHaveBeenCalledWith('guild', CASE_ID, 'reviewer', expect.any(Date));
  });

  it.each([
    ['a missing permission', { ...facts, permissions: '0' }, 'permission_denied'],
    ['a departed actor', { ...facts, present: false }, 'actor_unavailable'],
    ['another server', { ...facts, guildId: 'other' }, 'binding_mismatch'],
  ])('writes nothing for %s', async (_name, current, code) => {
    const markReviewed = jest.fn();
    const actions = createStaffReviewActions({
      port: { markReviewed },
      authority: { loadFresh: async () => current },
    });
    expect(await actions.markReviewed(context, { caseId: CASE_ID })).toEqual({
      kind: 'denied',
      code,
    });
    expect(markReviewed).not.toHaveBeenCalled();
  });
});

const workflow = workflowDefinitions.find((entry) => entry.id === 'request_staff_review')!;
describe('request command', () => {
  it('accepts only the cohort publicly and takes the frozen cases from the resolver', () => {
    expect(workflow).toMatchObject({
      toolName: 'drasil_request_staff_review',
      scope: 'drasil:moderate',
      delivery: 'direct',
      confirmationRule: 'shared_policy',
    });
    expect(workflow.inputSchema.parse({ cohort: COHORT })).toEqual({ cohort: COHORT });
    for (const extra of [{ selection: [] }, { skipped: [] }, { actor: 'x' }, { cohort: 'other' }])
      expect(workflow.inputSchema.safeParse({ cohort: COHORT, ...extra }).success).toBe(false);
    expect(() => workflow.parseCommand({ cohort: COHORT })).toThrow();
    const staffReview = {
      selection: [{ caseId: 'one', userId: 'member', revision: 0, dismissalId: 'dismissal' }],
      skipped: [{ caseId: 'two', reason: 'on_hold' as const }],
    };
    expect(workflow.parseCommand({ cohort: COHORT }, { staffReview })).toEqual({
      kind: 'request_staff_review',
      cohort: COHORT,
      ...staffReview,
    });
  });
});

describe('confirmed request', () => {
  const principal = delegatedActor(['drasil:read', 'drasil:moderate']);
  const invocation = {
    workflowId: 'request_staff_review' as const,
    guildId: 'guild',
    idempotencyKey: 'once',
    input: { cohort: COHORT },
  };
  const eligible = (count: number): StaffReviewCohort['eligible'] =>
    Array.from({ length: count }, (_, index) => ({
      caseId: `case-${index}`,
      userId: `member-${index}`,
      revision: 0,
      dismissalId: `dismissal-${index}`,
    }));

  interface Flow {
    readonly service: DelegatedActionService;
    readonly request: jest.Mock;
    setCohort(next: StaffReviewCohort): void;
  }
  function flow(initial: StaffReviewCohort): Flow {
    let cohort = initial;
    let intent: IntentRecord | null = null;
    let execution: ExecutionRecord | null = null;
    const store = {
      findIntentByKey: async () => intent,
      loadIntent: async () => intent,
      loadExecution: async () => execution,
      saveIntent: async (_principal: unknown, value: IntentRecord) => (intent = value),
      denyIntent: async () => (intent = { ...intent!, state: 'denied' }),
      async acceptIntent(_principal: unknown, _id: string, confirmationMethod: string) {
        if (!execution) {
          intent = { ...intent!, state: 'consumed', executionId: 'execution' };
          execution = {
            ...intent,
            executionId: 'execution',
            confirmationMethod,
            queueRequestId: null,
            startedAt: null,
            completedAt: null,
            outcome: null,
          } as ExecutionRecord;
        }
        return execution;
      },
      async startDirectExecution() {
        execution = { ...execution!, startedAt: new Date() };
        return { kind: 'new_execution', execution };
      },
      async completeExecution(_id: string, result: never) {
        const outcome = { kind: 'delegated_terminal' as const, result };
        execution = { ...execution!, completedAt: new Date(), outcome };
      },
    } as unknown as DelegationStore;
    const request = jest.fn(
      async (
        _guildId: string,
        selection: readonly { caseId: string }[]
      ): Promise<StaffReviewRequestResult[]> =>
        selection.map(({ caseId }) => ({ caseId, state: 'marked' }))
    );
    const allowed = async (): Promise<{ kind: 'allowed' }> => ({ kind: 'allowed' });
    const unused = { resolve: jest.fn() };
    const service = createDelegatedActionService({
      store,
      access: {
        authorizeWorkflowId: allowed,
        authorizeWorkflow: allowed,
        authorizeRead: allowed,
      } as unknown as DelegatedAccess,
      resolver: createHumanIntentResolver({
        cases: unused,
        reports: unused,
        setup: unused,
        containment: unused,
        staffReview: createStaffReviewIntentResolver({ selectCohort: async () => cohort }),
      }),
      direct: createDelegatedDirectExecutor({ staffReviewPort: { request } } as never),
    });
    return {
      service,
      request,
      setCohort: (next: StaffReviewCohort): void => {
        cohort = next;
      },
    };
  }

  it('confirms, marks the frozen cases once and replays the same receipt for the same key', async () => {
    const h = flow({
      eligible: eligible(2),
      skipped: [
        { caseId: 'old', reason: 'already_requested' },
        { caseId: 'held', reason: 'on_hold' },
      ],
    });
    const prepared = await h.service.submit(principal, invocation);
    expect(prepared).toMatchObject({
      state: 'confirmation_required',
      summary:
        'Mark 2 automatically closed cases for staff review. Member access, roles and threads are unchanged. 2 not selected: 1 already marked, 1 on hold.',
    });
    expect(h.request).not.toHaveBeenCalled();
    const confirm = (): Promise<PublicActionResult> =>
      h.service.confirm(principal, prepared.confirmationId!, 'client_confirmation');
    const result = await confirm();
    expect(result).toMatchObject({
      state: 'completed',
      outcome: {
        items: [
          { itemId: 'case-0', state: 'completed', status: 'marked' },
          { itemId: 'case-1', state: 'completed', status: 'marked' },
          { itemId: 'old', state: 'denied', status: 'already_requested' },
          { itemId: 'held', state: 'denied', status: 'on_hold' },
        ],
      },
    });
    expect(await confirm()).toMatchObject({ state: 'completed', executionId: 'execution' });
    expect(await h.service.submit(principal, invocation)).toMatchObject({
      state: 'completed',
      executionId: 'execution',
    });
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenCalledWith(
      'guild',
      eligible(2),
      principal.userId,
      expect.any(Date)
    );
  });

  it.each<[string, StaffReviewCohort]>([
    ['selection', { eligible: eligible(1), skipped: [] }],
    ['skipped set', { eligible: eligible(2), skipped: [{ caseId: 'x', reason: 'newer_case' }] }],
    ['revision', { eligible: eligible(2).map((item) => ({ ...item, revision: 1 })), skipped: [] }],
    [
      'member',
      { eligible: eligible(2).map((item) => ({ ...item, userId: 'another-member' })), skipped: [] },
    ],
  ])('rejects a confirmation as stale when the %s changed', async (_name, next) => {
    const h = flow({ eligible: eligible(2), skipped: [] });
    const { confirmationId } = await h.service.submit(principal, invocation);
    h.setCohort(next);
    expect(await h.service.confirm(principal, confirmationId!, 'client_confirmation')).toEqual({
      state: 'denied',
      code: 'stale_state',
    });
    expect(h.request).not.toHaveBeenCalled();
  });

  it('bounds one request and says how many cases remain', async () => {
    const skipped = Array.from({ length: 250 }, (_, index) => ({
      caseId: `skipped-${index}`,
      reason: staffReviewSkipReasons[index % staffReviewSkipReasons.length],
    }));
    const h = flow({ eligible: eligible(63), skipped });
    const prepared = await h.service.submit(principal, invocation);
    expect(prepared.summary).toContain('Mark the first 50 of 63');
    expect(prepared.summary).toContain('remaining 13');
    expect(prepared.summary).toContain('250 not selected');
    expect(prepared.summary).not.toMatch(/case-\d|member-\d|skipped-\d/);
    await h.service.confirm(principal, prepared.confirmationId!, 'client_confirmation');
    expect(h.request.mock.calls[0][1]).toHaveLength(50);
  });

  it('is unsupported in a runtime without a staff review adapter', async () => {
    const resolver = createHumanIntentResolver({} as never);
    expect(() => resolver.resolve(principal, invocation)).toThrow('unsupported_workflow');
    const command: HumanCommand = {
      kind: 'request_staff_review',
      cohort: COHORT,
      selection: [],
      skipped: [],
    };
    await expect(
      createDelegatedDirectExecutor({} as never).execute(
        userActionContext({ userId: 'actor', source: 'mcp' }),
        command,
        { kind: 'none' }
      )
    ).rejects.toThrow('unsupported_direct_workflow');
  });

  it.each([
    ['completed', ['marked', 'already_requested']],
    ['completed', []],
    ['partial', ['marked', 'skipped']],
  ])('projects %s for item statuses %j', (state, statuses) => {
    const items = statuses.map((status) => ({
      itemId: status,
      state: status === 'marked' ? 'completed' : 'denied',
      status,
    }));
    expect(
      projectHumanOutcome({ kind: 'request_staff_review' } as never, {
        kind: 'staff_review_batch',
        items,
      })
    ).toEqual({ state, outcome: { items } });
  });
});
