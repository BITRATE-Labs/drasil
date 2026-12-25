import { baseRow, persistence, manualChallengeRow } from './activeCaseFixture';
import { describe, expect, it } from 'vitest';
import { FixtureActiveCaseDataAdapter } from '../e2e/legacy/activeCaseDataAdapter';
import {
  PostgresActiveCaseDataAdapter,
  parseCaseSummaryRow,
  resolveCaseActionQueueStatus,
  resolveReportIntakeId,
} from './activeCaseDataAdapter';
import { parseCaseStaffReview } from './activeCaseSummary';

describe('activeCaseDataAdapter', () => {
  it.each([
    ['verified', 'drasil:captcha', 'drasil:captcha', 'security_check'],
    ['verified', '910000000000000003', '910000000000000003', 'moderator'],
    ['verified', '910000000000000003', '910000000000000004', undefined],
    ['verified', null, null, undefined],
    ['verified', 'drasil:other', 'drasil:other', undefined],
    ['pending', 'drasil:captcha', 'drasil:captcha', undefined],
  ] as const)(
    'attributes %s to the recorded resolver %s with action by %s',
    (status, resolver, actor, source) => {
      const summary = parseCaseSummaryRow({
        ...baseRow,
        status,
        resolved_by: resolver,
        last_actor_id: actor,
        last_action_type: 'verify',
      });
      expect(summary.verificationSource).toBe(source);
    }
  );
  it.each([
    ['closed_no_action', 'drasil:stale-case', 'inactivity_policy'],
    ['closed_no_action', '910000000000000003', undefined],
    ['pending', 'drasil:stale-case', undefined],
  ] as const)('attributes %s closed by %s to %s', (status, resolver, source) => {
    const summary = parseCaseSummaryRow({ ...baseRow, status, resolved_by: resolver });
    expect(summary.closureSource).toBe(source);
  });
  it.each([
    ['open', 'closed_no_action', 'drasil:stale-case', {}, { reviewedAt: null, reviewedBy: null }],
    ['reopened', 'pending', null, {}, undefined],
    ['closed again by a moderator', 'closed_no_action', '910000000000000003', {}, undefined],
    [
      'reviewed',
      'closed_no_action',
      'drasil:stale-case',
      { reviewed_at: '2026-12-24T12:00:00.000Z', reviewed_by: '910000000000000003' },
      { reviewedAt: '2026-12-24T12:00:00.000Z', reviewedBy: '910000000000000003' },
    ],
  ])('reads a staff review on a case that is %s', (_name, status, resolver, review, expected) => {
    const row = { ...baseRow, status, resolved_by: resolver };
    const marker = {
      requested_at: '2026-12-24T00:00:00.000Z',
      requested_by: '910000000000000003',
      reason: 'rollout_closure_access_restored',
      dismissal_id: 'dismissal-1',
      ...review,
    };
    expect(parseCaseStaffReview({ ...row, metadata: { staff_review: marker } })).toEqual(expected);
    expect(parseCaseStaffReview({ ...row, metadata: {} })).toBeUndefined();
  });
  it('preserves failed queue receipts for inline action feedback', () => {
    expect(resolveCaseActionQueueStatus('queued')).toBe('queued');
    expect(resolveCaseActionQueueStatus('processing')).toBe('queued');
    expect(resolveCaseActionQueueStatus('completed')).toBe('already_handled');
    expect(resolveCaseActionQueueStatus('failed')).toBe('failed');
  });

  it('parses pending case summary rows with surface links and stale state', () => {
    const summary = parseCaseSummaryRow(baseRow, new Date('2026-06-03T01:00:00.000Z'));

    expect(summary).toEqual(
      expect.objectContaining({
        id: 'ver-1',
        guildId: 'guild-1',
        userId: 'user-1',
        userIdentity: expect.objectContaining({
          displayLabel: 'stored-username',
          username: 'stored-username',
          id: 'user-1',
        }),
        stale: true,
        staleHours: 25,
        presenceState: 'in_server',
        confidence: 0.91,
        latestDetectionType: 'gpt_analysis',
        allowedActions: [
          'view_history',
          'verify_user',
          'kick_user',
          'ban_user',
          'close_no_action',
          'refresh_notification',
          'repair_thread',
        ],
      })
    );
    expect(summary.surfaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'admin_notification',
          url: 'https://discord.com/channels/guild-1/notification-channel-1/admin-message-1',
          desktopUrl:
            'discord://discord.com/channels/guild-1/notification-channel-1/admin-message-1',
        }),
        expect.objectContaining({
          kind: 'source_message',
          url: 'https://discord.com/channels/guild-1/source-channel-1/source-message-1',
          desktopUrl: 'discord://discord.com/channels/guild-1/source-channel-1/source-message-1',
        }),
      ])
    );
  });

  it('offers account quarantine only when the server feature is enabled', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, server_settings: { account_quarantine_enabled: true } },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.allowedActions).toContain('quarantine_compromised_account');
  });

  it('offers a moderator challenge only when browser checks are enabled and unused', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, server_settings: { captcha_mode: 'manual' } },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.allowedActions).toContain('challenge_user');
    expect(summary.captchaChallenge).toBeNull();
  });

  it('retains bypass but hides issuance when None retains an active preference', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, server_settings: { captcha_method: 'none', captcha_mode: 'suspicious_join' } },
      new Date('2026-06-03T01:00:00.000Z')
    );
    expect(summary.allowedActions).not.toContain('challenge_user');
  });

  it.each(['pending', 'failed', 'expired'] as const)(
    'retains moderator bypass for %s after selecting None',
    (status) => {
      const summary = parseCaseSummaryRow(
        {
          ...baseRow,
          server_settings: { captcha_method: 'none', captcha_mode: 'suspicious_join' },
          captcha_status: status,
          captcha_request_source: 'moderator',
          captcha_pass_effect: 'evidence_only',
          captcha_generation: 1,
          captcha_submission_count: 0,
          captcha_expires_at: '2026-06-04T00:00:00.000Z',
          captcha_requested_at: '2026-06-03T00:00:00.000Z',
          captcha_delivered_at: null,
          captcha_delivery_error_code: null,
          captcha_passed_at: null,
          captcha_bypassed_at: null,
          captcha_bypassed_by: null,
          captcha_bypass_reason: null,
        },
        new Date('2026-06-03T01:00:00.000Z')
      );
      expect(summary.allowedActions).toContain('bypass_captcha');
      expect(summary.allowedActions).not.toContain('retry_captcha');
      expect(summary.allowedActions).not.toContain('challenge_user');
    }
  );

  it.each([
    ['automatic_suspicious_join', 'verify_join_only'],
    ['automatic_trap_role', 'verify_trap_only'],
  ] as const)(
    'maps a pending %s challenge and replaces challenge with bypass',
    (requestSource, passEffect) => {
      const summary = parseCaseSummaryRow(
        {
          ...baseRow,
          server_settings: { captcha_mode: 'suspicious_join' },
          captcha_method: 'discord_image',
          captcha_method_revision: 2,
          captcha_status: 'pending',
          captcha_request_source: requestSource,
          captcha_pass_effect: passEffect,
          captcha_generation: 1,
          captcha_submission_count: 2,
          captcha_expires_at: new Date('2026-06-04T00:00:00.000Z'),
          captcha_requested_at: new Date('2026-06-03T00:00:00.000Z'),
          captcha_delivered_at: new Date('2026-06-03T00:01:00.000Z'),
          captcha_delivery_error_code: null,
          captcha_passed_at: null,
          captcha_bypassed_at: null,
          captcha_bypassed_by: null,
          captcha_bypass_reason: null,
          captcha_history: [
            {
              generation: 1,
              requestSource,
              passEffect,
              caseRevisionAtIssue: 0,
              requestedBy: null,
              requestedAt: '2026-06-03T00:00:00.000Z',
              presentedAt: '2026-06-03T00:01:00.000Z',
              outcome: null,
              outcomeAt: null,
              deliveryErrorCode: null,
              bypassedBy: null,
              bypassedAt: null,
              bypassReason: null,
            },
          ],
        },
        new Date('2026-06-03T01:00:00.000Z')
      );

      expect(summary.captchaChallenge).toEqual(
        expect.objectContaining({
          method: 'discord_image',
          methodRevision: 2,
          requestSource,
          passEffect,
          status: 'pending',
          submissionCount: 2,
          generation: 1,
        })
      );
      expect(summary.captchaChallenge?.history).toEqual([
        expect.objectContaining({
          method: 'turnstile',
          methodRevision: 0,
          requestSource,
          passEffect,
          generation: 1,
          presentedAt: '2026-06-03T00:01:00.000Z',
        }),
      ]);
      expect(summary.allowedActions).toContain('bypass_captcha');
      expect(summary.allowedActions).not.toContain('challenge_user');
    }
  );

  it('offers immediate retry when a pending challenge was not delivered', () => {
    const summary = parseCaseSummaryRow(
      {
        ...manualChallengeRow(),
        captcha_status: 'pending',
        captcha_submission_count: 0,
        captcha_delivered_at: null,
        captcha_delivery_error_code: 'discord_delivery_failed',
        captcha_passed_at: null,
        captcha_bypassed_at: null,
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.allowedActions).toContain('retry_captcha');
    expect(summary.allowedActions).toContain('bypass_captcha');
  });

  it('never offers another challenge after a pass', () => {
    const summary = parseCaseSummaryRow(
      {
        ...manualChallengeRow(),
        captcha_status: 'passed',
        captcha_delivered_at: new Date('2026-06-03T00:01:00.000Z'),
        captcha_bypassed_at: null,
        captcha_submission_count: 1,
        captcha_passed_at: new Date('2026-06-03T00:02:00.000Z'),
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.allowedActions).not.toContain('challenge_user');
    expect(summary.allowedActions).not.toContain('retry_captcha');
    expect(summary.allowedActions).not.toContain('bypass_captcha');
  });

  it.each(['failed', 'expired'] as const)(
    'offers retry or bypass when a challenge is %s',
    (captchaStatus) => {
      const summary = parseCaseSummaryRow(
        {
          ...manualChallengeRow(),
          captcha_status: captchaStatus,
          captcha_delivered_at: new Date('2026-06-03T00:01:00.000Z'),
          captcha_passed_at: null,
          captcha_bypassed_at: null,
          captcha_submission_count: 5,
        },
        new Date('2026-06-03T01:00:00.000Z')
      );

      expect(summary.allowedActions).toContain('retry_captcha');
      expect(summary.allowedActions).toContain('bypass_captcha');
    }
  );

  it('parses parked quarantine effects and keeps the case outside normal review actions', () => {
    const summary = parseCaseSummaryRow(
      {
        ...baseRow,
        case_kind: 'compromised_account',
        attention_state: 'parked',
        containment_status: 'contained',
        parked_at: new Date('2026-06-02T12:00:00.000Z'),
        parked_by: 'moderator-1',
        server_settings: { account_quarantine_enabled: true },
        metadata: {
          account_quarantine: {
            removed_role_ids: ['role-1', 'role-2'],
            retained_roles: [{ role_id: 'managed-role' }],
            failed_removals: [],
            member_bypasses: [],
          },
        },
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary).toEqual(
      expect.objectContaining({
        caseKind: 'compromised_account',
        attentionState: 'parked',
        containmentStatus: 'contained',
        parkedBy: 'moderator-1',
        quarantineEffects: {
          removedRoleCount: 2,
          retainedRoleCount: 1,
          failedRoleCount: 0,
          memberBypassCount: 0,
        },
      })
    );
    expect(summary.allowedActions).toEqual([
      'view_history',
      'verify_user',
      'kick_user',
      'ban_user',
      'refresh_notification',
    ]);
  });

  it('does not expose close-no-action when a parked user has left the server', () => {
    const summary = parseCaseSummaryRow(
      {
        ...baseRow,
        case_kind: 'compromised_account',
        attention_state: 'parked',
        containment_status: 'contained',
        latest_outcome_type: 'member_left',
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.presenceState).toBe('left_or_removed');
    expect(summary.allowedActions).toEqual(['view_history', 'ban_by_id', 'refresh_notification']);
  });

  it('does not expose close-no-action for an incomplete compromised quarantine', () => {
    const summary = parseCaseSummaryRow(
      {
        ...baseRow,
        case_kind: 'compromised_account',
        attention_state: 'review_required',
        containment_status: 'incomplete',
        server_settings: { account_quarantine_enabled: true },
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.allowedActions).not.toContain('close_no_action');
    expect(summary.allowedActions).toEqual(
      expect.arrayContaining([
        'verify_user',
        'kick_user',
        'ban_user',
        'quarantine_compromised_account',
        'repair_thread',
      ])
    );
  });

  it('does not expose close-no-action when an incomplete quarantined user has left', () => {
    const summary = parseCaseSummaryRow(
      {
        ...baseRow,
        case_kind: 'compromised_account',
        attention_state: 'review_required',
        containment_status: 'incomplete',
        latest_outcome_type: 'member_left',
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.allowedActions).toEqual(['view_history', 'ban_by_id', 'refresh_notification']);
  });

  it('falls back to the admin channel when notification channel is missing', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, notification_channel_id: null },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.surfaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'admin_notification',
          url: 'https://discord.com/channels/guild-1/admin-channel-1/admin-message-1',
        }),
      ])
    );
  });

  it('prefers snapshot identity over stored username', () => {
    const summary = parseCaseSummaryRow(
      {
        ...baseRow,
        metadata: {
          user_snapshot: {
            username: 'snapshot-username',
            global_name: 'Snapshot Global',
            nickname: 'Snapshot Nick',
            display_name: 'Server Effective Name',
            avatar_url: 'https://cdn.discordapp.com/embed/avatars/3.png',
          },
        },
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.userIdentity).toEqual({
      id: 'user-1',
      username: 'snapshot-username',
      globalName: 'Snapshot Global',
      nickname: 'Snapshot Nick',
      displayName: 'Server Effective Name',
      avatarUrl: 'https://cdn.discordapp.com/embed/avatars/3.png',
      displayLabel: 'Server Effective Name',
    });
  });

  it('marks cases without current membership evidence as unknown', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, member_user_id: null },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.presenceState).toBe('unknown');
    expect(summary.allowedActions).toEqual([
      'view_history',
      'ban_by_id',
      'close_no_action',
      'refresh_notification',
    ]);
  });

  it('marks departed users with ban-by-id and close actions', () => {
    const summary = parseCaseSummaryRow(
      {
        ...baseRow,
        metadata: { membership_state: 'left_or_removed' },
        latest_outcome_type: 'member_left',
      },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.presenceState).toBe('left_or_removed');
    expect(summary.allowedActions).toEqual([
      'view_history',
      'ban_by_id',
      'close_no_action',
      'refresh_notification',
    ]);
  });

  it('marks externally banned users with sync action', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, latest_outcome_type: 'banned' },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.presenceState).toBe('banned');
    expect(summary.allowedActions).toEqual([
      'view_history',
      'sync_existing_ban',
      'refresh_notification',
    ]);
  });

  it('keeps externally banned resolved rows read-only', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, latest_outcome_type: 'banned', status: 'banned' },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.presenceState).toBe('banned');
    expect(summary.allowedActions).toEqual(['view_history', 'refresh_notification']);
  });

  it('exposes reopen for resolved cases when the member is still in server', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, status: 'verified' },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.presenceState).toBe('in_server');
    expect(summary.allowedActions).toEqual(['view_history', 'reopen_case', 'refresh_notification']);
  });

  it('does not expose refresh when a case has no stored notification message', () => {
    const summary = parseCaseSummaryRow(
      { ...baseRow, notification_message_id: null },
      new Date('2026-06-03T01:00:00.000Z')
    );

    expect(summary.allowedActions).toEqual([
      'view_history',
      'verify_user',
      'kick_user',
      'ban_user',
      'close_no_action',
      'repair_thread',
    ]);
  });

  it('keeps report evidence tied to the opening detection metadata', () => {
    expect(
      resolveReportIntakeId(
        { reportIntakeId: 'opening-intake' },
        { reportIntakeId: 'latest-intake' }
      )
    ).toBe('opening-intake');
    expect(resolveReportIntakeId({}, { reportIntakeId: 'latest-intake' })).toBe('latest-intake');
    expect(resolveReportIntakeId({}, {})).toBeNull();
  });

  it('queues fixture case actions only when the action is allowed', async () => {
    const adapter = new FixtureActiveCaseDataAdapter();

    for (const [action, caseId, requestId] of [
      ['repair_thread', 'case-stale', 'fixture-case-action-repair_thread-case-stale'],
      ['refresh_notification', 'case-stale', 'fixture-case-action-refresh_notification-case-stale'],
      ['verify_user', 'case-left', null],
      ['sync_existing_ban', 'case-banned', 'fixture-case-action-sync_existing_ban-case-banned'],
    ] as const) {
      const result = adapter.queueCaseAction({
        action,
        caseId,
        adminId: 'admin-1',
        guildId: 'guild-1',
      });
      const expected =
        requestId === null
          ? { action, caseId, requestId, status: 'not_allowed' }
          : {
              action,
              caseId,
              requestId,
              receipt: { id: requestId, status: 'queued' },
              status: 'queued',
            };
      await expect(result).resolves.toEqual(expected);
    }
  });

  it('lists resolved fixture cases newest first with read-only actions', async () => {
    const adapter = new FixtureActiveCaseDataAdapter();

    await expect(adapter.listResolvedCases('guild-1')).resolves.toEqual([
      expect.objectContaining({
        id: 'case-resolved-ban',
        allowedActions: ['view_history', 'refresh_notification'],
      }),
      expect.objectContaining({
        id: 'case-resolved-verified',
        allowedActions: ['view_history', 'reopen_case'],
      }),
    ]);
  });

  it('provides a representative parked fixture outside the review queue', async () => {
    const adapter = new FixtureActiveCaseDataAdapter();

    await expect(adapter.listParkedCases()).resolves.toEqual([
      expect.objectContaining({
        attentionState: 'parked',
        caseKind: 'compromised_account',
        containmentStatus: 'contained',
      }),
    ]);
  });
});

it('preserves an unknown case detection date while keeping known dates intact', async () => {
  persistence.query.mockImplementation(async (sql: string) => ({
    rows: sql.includes('from verification_events ve')
      ? [baseRow]
      : sql.includes('select id, detection_type, confidence, detected_at, reasons')
        ? [
            {
              id: 'unknown',
              detection_type: 'suspicious_content',
              confidence: 0.8,
              detected_at: null,
              reasons: [],
            },
            {
              id: 'known',
              detection_type: 'suspicious_content',
              confidence: 0.8,
              detected_at: '2026-10-21T14:40:00.000Z',
              reasons: [],
            },
          ]
        : [],
  }));
  const result = await new PostgresActiveCaseDataAdapter().getCaseDetail('guild-1', 'ver-1');
  expect(result?.detectionHistory.map((item) => item.detectedAt)).toEqual([
    null,
    '2026-10-21T14:40:00.000Z',
  ]);
});

it('renders persisted case failures as sanitized evidence with no Discord links', async () => {
  persistence.query.mockImplementation(async (sql: string) => ({
    rows: sql.includes('from verification_events ve')
      ? [
          {
            ...baseRow,
            thread_id: null,
            notification_channel_id: null,
            notification_message_id: null,
            metadata: {
              action_failures: [
                {
                  action: 'notification',
                  message: 'private detail',
                  at: '2026-11-11T00:00:00.000Z',
                },
              ],
            },
          },
        ]
      : [],
  }));
  const result = await new PostgresActiveCaseDataAdapter().getCaseDetail('guild-1', 'ver-1');
  expect(result?.evidenceItems[0].content).toContain('Notification delivery failed.');
  expect(JSON.stringify(result?.evidenceItems)).not.toContain('private detail');
});

it('shows a confirmed role separately from failed thread creation in case evidence', async () => {
  persistence.query.mockImplementation(async (sql: string) => ({
    rows: sql.includes('from verification_events ve')
      ? [
          {
            ...baseRow,
            case_role_active: true,
            metadata: {
              action_failures: [
                { action: 'thread', message: 'private detail', at: '2026-11-11T00:00:00.000Z' },
              ],
            },
          },
        ]
      : [],
  }));
  const result = await new PostgresActiveCaseDataAdapter().getCaseDetail('guild-1', 'ver-1');
  expect(result?.evidenceItems[0].content).toContain(
    'Case role applied. Case thread could not be created.'
  );
});

it.each(['kicked', 'unknown', 'pending'])(
  'does not offer repeat kick for confirmed or uncertain case outcomes (%s)',
  async (outcome) => {
    const row = {
      ...baseRow,
      metadata: {
        automatic_moderation_response: {
          action: 'kick',
          outcome,
          attention: 'required',
          caseId: null,
          updatedAt: '2026-11-11T00:00:00.000Z',
          failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
        },
      },
    };
    expect(parseCaseSummaryRow(row).allowedActions).not.toContain('kick_user');
    persistence.query.mockImplementation(async (sql: string) => ({
      rows: sql.includes('from verification_events ve') ? [row] : [],
    }));
    const detail = await new PostgresActiveCaseDataAdapter().getCaseDetail('guild-1', 'ver-1');
    expect(detail?.allowedActions).not.toContain('kick_user');
  }
);
