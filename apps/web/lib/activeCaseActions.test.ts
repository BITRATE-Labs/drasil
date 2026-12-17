import { baseRow, persistence } from './activeCaseFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueCaseActionInput } from './activeCaseDataAdapter';
import { PostgresActiveCaseDataAdapter, parseCaseSummaryRow } from './activeCaseDataAdapter';

describe('case action admission and submission', () => {
  const challengeId = '11111111-1111-4111-8111-111111111111';
  const input: QueueCaseActionInput = {
    action: 'retry_captcha',
    adminId: 'moderator',
    guildId: 'guild',
    caseId: 'case',
    attemptId: 'attempt-1',
    expectedCaptchaChallengeId: challengeId,
    expectedCaptchaGeneration: 2,
  };
  function arrange() {
    const adapter = new PostgresActiveCaseDataAdapter();
    const summary = parseCaseSummaryRow({
      ...baseRow,
      id: 'case',
      server_id: 'guild',
      user_id: 'user',
      captcha_id: challengeId,
      captcha_status: 'pending',
      captcha_generation: 2,
      captcha_request_source: 'moderator',
      captcha_pass_effect: 'evidence_only',
      captcha_submission_count: 0,
      captcha_expires_at: new Date('2026-10-21T00:00:00Z'),
      captcha_requested_at: new Date('2026-10-20T00:00:00Z'),
      captcha_delivered_at: null,
      captcha_delivery_error_code: null,
      captcha_passed_at: null,
      captcha_bypassed_at: null,
      captcha_bypassed_by: null,
      captcha_bypass_reason: null,
    });
    vi.spyOn(adapter, 'getCaseDetail').mockResolvedValue({
      ...summary,
      notes: null,
      evidenceItems: [],
      messageContext: [],
      detectionHistory: [],
      moderationOutcomes: [],
      allowedActions: ['retry_captcha', 'bypass_captcha', 'quarantine_compromised_account'],
    });
    return adapter;
  }
  beforeEach(() => {
    vi.restoreAllMocks();
    persistence.query.mockReset();
  });

  it('does not enqueue missing repeatable attempt', async () => {
    const adapter = arrange();
    for (const action of ['retry_captcha', 'bypass_captcha'] as const) {
      expect((await adapter.queueCaseAction({ ...input, action, attemptId: null })).status).toBe(
        'not_allowed'
      );
    }
    expect(persistence.query).not.toHaveBeenCalled();
  });

  it('does not enqueue stale challenge generation', async () => {
    const adapter = arrange();
    for (const action of ['retry_captcha', 'bypass_captcha'] as const) {
      for (const expectedCaptchaGeneration of [1, null, undefined]) {
        expect(
          (await adapter.queueCaseAction({ ...input, action, expectedCaptchaGeneration })).status
        ).toBe('not_allowed');
      }
      expect(
        (await adapter.queueCaseAction({ ...input, action, expectedCaptchaChallengeId: null }))
          .status
      ).toBe('not_allowed');
    }
    expect(persistence.query).not.toHaveBeenCalled();
  });

  it('rejects generation 2 confirmation when the server now holds generation 3 before queueing', async () => {
    const adapter = arrange();
    const current = await adapter.getCaseDetail('guild', 'case');
    vi.mocked(adapter.getCaseDetail).mockResolvedValue({
      ...current!,
      captchaChallenge: { ...current!.captchaChallenge!, generation: 3 },
    });
    expect((await adapter.queueCaseAction(input)).status).toBe('not_allowed');
    expect(persistence.query).not.toHaveBeenCalled();
  });

  it('rejects changed displayed method and revision before queueing', async () => {
    const adapter = arrange();
    persistence.query.mockResolvedValue({ rows: [{ id: 'unexpected-queue', status: 'queued' }] });
    for (const binding of [
      { expectedCaptchaMethod: 'discord_image', expectedCaptchaMethodRevision: 0 },
      { expectedCaptchaMethod: 'turnstile', expectedCaptchaMethodRevision: 4 },
    ] as const) {
      expect((await adapter.queueCaseAction({ ...input, ...binding })).status).toBe('not_allowed');
    }
    expect(persistence.query).not.toHaveBeenCalled();
  });

  it('does not enqueue an unavailable quarantine preview', async () => {
    const adapter = arrange();
    expect(
      (
        await adapter.queueCaseAction({
          ...input,
          action: 'quarantine_compromised_account',
          quarantinePhase: 'execute',
          previewRequestId: null,
        })
      ).status
    ).toBe('not_allowed');
    expect(persistence.query).not.toHaveBeenCalled();
  });

  it.each([
    {
      action: 'retry_captcha',
      attemptId: 'attempt-1',
      key: 'web:case-action:retry_captcha:guild:case:attempt-1',
      actionType: 'retry_captcha_challenge',
    },
    {
      action: 'bypass_captcha',
      attemptId: 'attempt-2',
      key: 'web:case-action:bypass_captcha:guild:case:attempt-2',
      actionType: 'bypass_captcha_challenge',
    },
  ] as const)(
    'persists the submitted $action attempt and challenge binding',
    async ({ action, attemptId, key, actionType }) => {
      const adapter = arrange();
      persistence.query.mockResolvedValueOnce({ rows: [{ id: 'request', status: 'queued' }] });
      expect(
        await adapter.queueCaseAction({ ...input, action, attemptId, reason: 'Reviewed evidence' })
      ).toEqual({
        action,
        caseId: 'case',
        requestId: 'request',
        receipt: { id: 'request', status: 'queued' },
        status: 'queued',
      });
      expect(persistence.query).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('insert into moderation_action_requests'),
        [
          'guild',
          actionType,
          'moderator',
          'web',
          'user',
          null,
          null,
          'case',
          null,
          key,
          JSON.stringify({
            case_action: action,
            requested_surface: 'web',
            expected_challenge_id: challengeId,
            expected_generation: 2,
            ...(action === 'bypass_captcha' ? { reason: 'Reviewed evidence' } : {}),
          }),
        ]
      );
    }
  );
});

describe('activeCaseDataAdapter CAPTCHA recovery actions', () => {
  it('offers retry after a cancelled challenge is reopened with the case', () => {
    const summary = parseCaseSummaryRow(
      {
        ...baseRow,
        server_settings: { captcha_mode: 'manual' },
        captcha_status: 'cancelled',
        captcha_request_source: 'moderator',
        captcha_pass_effect: 'evidence_only',
        captcha_generation: 1,
        captcha_submission_count: 0,
        captcha_expires_at: new Date('2026-06-04T00:00:00.000Z'),
        captcha_requested_at: new Date('2026-06-03T00:00:00.000Z'),
        captcha_delivery_error_code: null,
        captcha_bypassed_by: null,
        captcha_bypass_reason: null,
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.allowedActions).toContain('retry_captcha');
  });

  it('does not offer CAPTCHA issuance or retry when the case subject is absent', () => {
    const unused = parseCaseSummaryRow(
      {
        ...baseRow,
        member_user_id: null,
        server_settings: { captcha_mode: 'manual' },
      },
      new Date('2026-06-03T01:00:00.000Z')
    );
    const failed = parseCaseSummaryRow(
      {
        ...baseRow,
        member_user_id: null,
        server_settings: { captcha_mode: 'manual' },
        captcha_status: 'failed',
        captcha_request_source: 'moderator',
        captcha_pass_effect: 'evidence_only',
        captcha_generation: 1,
        captcha_submission_count: 5,
        captcha_expires_at: new Date('2026-06-04T00:00:00.000Z'),
        captcha_requested_at: new Date('2026-06-03T00:00:00.000Z'),
        captcha_delivery_error_code: null,
        captcha_bypassed_by: null,
        captcha_bypass_reason: null,
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(unused.allowedActions).not.toContain('challenge_user');
    expect(failed.allowedActions).not.toContain('retry_captcha');
    expect(failed.allowedActions).toContain('bypass_captcha');
  });
});

describe('shared case moderation policy availability', () => {
  it.each(['review_required', 'parked'] as const)(
    'hides disabled moderation for %s cases',
    (attention_state) => {
      const summary = parseCaseSummaryRow({
        ...baseRow,
        attention_state,
        server_settings: {
          moderator_ban_action_enabled: false,
          moderator_kick_action_enabled: false,
        },
      });
      expect(summary.allowedActions).not.toContain('ban_user');
      expect(summary.allowedActions).not.toContain('kick_user');
      const departed = parseCaseSummaryRow({
        ...baseRow,
        attention_state,
        member_user_id: null,
        latest_outcome_type: 'member_left',
        server_settings: { moderator_ban_action_enabled: false },
      });
      expect(departed.allowedActions).not.toContain('ban_by_id');
    }
  );
  it('keeps reason-required actions available so the user can supply a reason', () => {
    const summary = parseCaseSummaryRow({
      ...baseRow,
      server_settings: {
        moderator_ban_action_requires_reason: true,
        moderator_kick_action_requires_reason: true,
      },
    });
    expect(summary.allowedActions).toContain('ban_user');
    expect(summary.allowedActions).toContain('kick_user');
  });
});
