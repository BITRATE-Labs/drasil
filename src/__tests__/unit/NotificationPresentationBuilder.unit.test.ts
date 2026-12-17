import { EmbedBuilder, ThreadChannel } from 'discord.js';
import { NotificationPresentationBuilder } from '../../services/NotificationPresentationBuilder';
import { AdminActionType, DetectionType, VerificationStatus } from '../../repositories/types';
import {
  buildMember,
  buildDetectionEvent,
  buildDetectionResult,
  buildVerificationEvent,
  getField,
  setupNotificationPresentation,
} from './notificationPresentationBuilderTestHarness';

describe('NotificationPresentationBuilder (unit)', () => {
  const { builder } = setupNotificationPresentation();

  it('describes the report-opened notice as a historical event', () => {
    const embed = new NotificationPresentationBuilder()
      .createReportIntakeStartedEmbed(buildMember(), {
        id: 'thread-1',
        url: 'https://discord.com/channels/guild-1/thread-1',
      } as ThreadChannel)
      .toJSON();
    expect(embed.description).toBe(
      '<@user-1> opened a private report thread. No report was submitted when the thread opened.'
    );
  });

  it('renders stored intake reports once with a reporter mention and thread link', () => {
    const reason =
      'Report intake target confirmed by staff.\nReport intake ID: intake-1\nReport thread ID: 1554640900225900658\nEvidence entries: 3\nReporter context: Unsolicited DM.\nPlease review it.';
    const event = buildDetectionEvent({
      detection_type: DetectionType.USER_REPORT,
      metadata: { source: 'report_intake', reporterId: '233815839806193664', reason },
    });
    const detection = buildDetectionResult({
      triggerSource: DetectionType.USER_REPORT,
      detectionEventId: event.id,
      triggerContent: reason,
      reasons: [`Reported by user 233815839806193664. Reason: ${reason}`],
    });
    const anotherReport = buildDetectionEvent({
      id: 'other-report',
      detection_type: DetectionType.USER_REPORT,
      metadata: { reporterId: '999999999999999999', reason: 'A different report' },
    });
    for (const embed of [
      builder.createSuspiciousUserEmbed(buildMember(), detection, buildVerificationEvent(), [
        event,
      ]),
      builder.createObservedDetectionEmbed(buildMember(), detection, [anotherReport, event]),
    ]) {
      expect(getField(embed, 'Report')).toBe(
        'Reported by <@233815839806193664> · [View report](https://discord.com/channels/guild-1/1554640900225900658)\n```\nUnsolicited DM.\nPlease review it.\n```'
      );
      expect(getField(embed, 'Trigger')).toBeUndefined();
      expect(getField(embed, 'Reasons')).toBeUndefined();
      expect(getField(embed, 'Report Signal')).toBeUndefined();
      expect(JSON.stringify(embed.toJSON())).not.toContain('intake-1');
      expect(JSON.stringify(embed.toJSON())).not.toContain('Evidence entries');
    }
    const caseEmbed = builder.createSuspiciousUserEmbed(
      buildMember(),
      detection,
      buildVerificationEvent(),
      [event]
    );
    expect(caseEmbed.data.description).toBe(
      '<@user-1> has an open case awaiting moderator review.'
    );
    expect(getField(caseEmbed, 'Detection History')).toBeUndefined();
    const multipleEvents = builder.createSuspiciousUserEmbed(
      buildMember(),
      detection,
      buildVerificationEvent(),
      [event, anotherReport]
    );
    expect(getField(multipleEvents, 'Detection History')).toContain('user report');
  });

  it('keeps ordinary report reasons and handles missing or invalid report metadata', () => {
    const detection = buildDetectionResult({
      triggerSource: DetectionType.USER_REPORT,
      triggerContent: 'Please review this message.\nEvidence entries: this is reporter text.',
      detectionEventId: 'missing',
    });
    const embed = builder.createSuspiciousUserEmbed(
      buildMember(),
      detection,
      buildVerificationEvent(),
      [buildDetectionEvent({ metadata: { reporterId: 'wrong-reporter', reason: 'Wrong reason' } })]
    );
    expect(getField(embed, 'Report')).toBe(
      'Reported by a user\n```\nPlease review this message.\nEvidence entries: this is reporter text.\n```'
    );
    const invalidMetadata = builder.createObservedDetectionEmbed(
      buildMember(),
      { ...detection, detectionEventId: 'event-1' },
      [
        buildDetectionEvent({
          detection_type: DetectionType.USER_REPORT,
          metadata: { reporterId: '@everyone', reason: 'Review this DM.' },
        }),
      ]
    );
    expect(getField(invalidMetadata, 'Report')).toBe('Reported by a user\n`Review this DM.`');
  });

  it.each([
    ['An unsolicited friend request', '`An unsolicited friend request`'],
    ['A `generic` name', '`A \\`generic\\` name`'],
    ['A ````generic```` name', '`A \\`\\`\\`\\`generic\\`\\`\\`\\` name`'],
    ['A `````generic````` name', '`A \\`\\`\\`\\`\\`generic\\`\\`\\`\\`\\` name`'],
    ['A \\`generic\\` name', '`A \\\\\\`generic\\\\\\` name`'],
    [
      'First line\n`````second line`````',
      '```\nFirst line\n\\`\\`\\`\\`\\`second line\\`\\`\\`\\`\\`\n```',
    ],
    ['First line\n```second line```', '```\nFirst line\n\\`\\`\\`second line\\`\\`\\`\n```'],
    ['x'.repeat(1100), `\`${'x'.repeat(1000)}...\``],
    ['first\n' + 'x'.repeat(1100), `\`\`\`\nfirst\n${'x'.repeat(988)}...\n\`\`\``],
  ])('quotes reporter text safely (example %#)', (reason, quotedReason) => {
    const detection = buildDetectionResult({
      triggerSource: DetectionType.USER_REPORT,
      triggerContent: reason,
    });
    for (const embed of [
      builder.createObservedDetectionEmbed(buildMember(), detection, []),
      builder.createSuspiciousUserEmbed(buildMember(), detection, buildVerificationEvent(), []),
    ]) {
      expect(getField(embed, 'Report')).toBe(`Reported by a user\n${quotedReason}`);
      expect(getField(embed, 'Report')!.length).toBeLessThanOrEqual(1024);
    }
  });

  it('omits intake routing details when no reporter context was provided', () => {
    const reason =
      'Report intake target confirmed by reporter.\nReport intake ID: intake-2\nEvidence entries: 2';
    const embed = builder.createObservedDetectionEmbed(
      buildMember(),
      buildDetectionResult({
        triggerSource: DetectionType.USER_REPORT,
        triggerContent: reason,
        detectionEventId: 'event-1',
      }),
      [
        buildDetectionEvent({
          detection_type: DetectionType.USER_REPORT,
          metadata: { source: 'report_intake', reporterId: '233815839806193664', reason },
        }),
      ]
    );
    expect(getField(embed, 'Report')).toBe('Reported by <@233815839806193664>');
    expect(getField(embed, 'Recent Detection History')).toBeUndefined();
  });

  it('keeps the latest action once and retains earlier distinct actions', () => {
    const embed = new EmbedBuilder();
    builder.upsertAdminActionLog(embed, AdminActionType.OPEN_CASE, 'admin-1', 1800000000);
    expect(getField(embed, 'Action Log')).toBeUndefined();
    builder.upsertAdminActionLog(embed, AdminActionType.OPEN_CASE, 'admin-1', 1800000000);
    expect(getField(embed, 'Action Log')).toBeUndefined();
    builder.upsertAdminActionLog(embed, AdminActionType.VERIFY, 'admin-2', 1800000100);
    expect(getField(embed, 'Action Log')).toBe('• Opened case by <@admin-1> at <t:1800000000:F>');
    expect(getField(embed, 'Latest Admin Action')).toBe(
      'Verified by <@admin-2> at <t:1800000100:F>'
    );
  });

  it('retains the newest complete history entries when the action log fills up', () => {
    const embed = new EmbedBuilder();
    for (let index = 0; index < 40; index++) {
      builder.upsertAdminActionLog(embed, AdminActionType.OPEN_CASE, 'admin-1', 1800000000 + index);
    }
    const history = getField(embed, 'Action Log')!;
    expect(history.length).toBeLessThanOrEqual(1024);
    expect(history).toContain('<t:1800000038:F>');
    expect(history).not.toContain('<t:1800000000:F>');
    expect(
      history.split('\n').every((entry) => /^• Opened case by <@admin-1> at <t:\d+:F>$/.test(entry))
    ).toBe(true);
    builder.upsertAdminActionLog(embed, AdminActionType.VERIFY, 'admin-2', 1800000040);
    expect(getField(embed, 'Action Log')).toContain('<t:1800000039:F>');
    expect(getField(embed, 'Latest Admin Action')).toBe(
      'Verified by <@admin-2> at <t:1800000040:F>'
    );
  });

  it('compacts successful quarantine while keeping incomplete-removal warnings', () => {
    const restriction = {
      status: 'quarantined',
      mode: 'on',
      removed_role_count: 12,
      planned_role_count: 12,
      skipped_role_count: 0,
      failed_removal_count: 0,
    };
    const successful = builder.createSuspiciousUserEmbed(
      buildMember(),
      buildDetectionResult(),
      buildVerificationEvent({ metadata: { role_quarantine: { restriction } } }),
      []
    );
    expect(getField(successful, 'Role Quarantine')).toBe('Active · 12 roles removed');
    const incomplete = builder.createSuspiciousUserEmbed(
      buildMember(),
      buildDetectionResult(),
      buildVerificationEvent({
        metadata: {
          role_quarantine: {
            restriction: { ...restriction, removed_role_count: 10, failed_removal_count: 2 },
          },
        },
      }),
      []
    );
    expect(getField(incomplete, 'Role Quarantine')).toContain('removed 10 of 12');
    expect(getField(incomplete, 'Role Quarantine')).toContain('failed 2');
  });

  it('does not label restored quarantine as active', () => {
    const embed = builder.createSuspiciousUserEmbed(
      buildMember(),
      buildDetectionResult(),
      buildVerificationEvent({
        status: VerificationStatus.VERIFIED,
        metadata: {
          role_quarantine: {
            restriction: {
              status: 'quarantined',
              mode: 'on',
              removed_role_count: 12,
              planned_role_count: 12,
              skipped_role_count: 0,
              failed_removal_count: 0,
            },
            restore: {
              status: 'restored',
              restored_role_count: 12,
              attempted_role_count: 12,
              skipped_role_count: 0,
              failed_restore_count: 0,
            },
          },
        },
      }),
      []
    );
    expect(getField(embed, 'Role Quarantine')).not.toContain('Active');
    expect(getField(embed, 'Role Quarantine')).toContain('removed 12 of 12');
    expect(getField(embed, 'Role Quarantine')).toContain('Restore: restored; restored 12 of 12');
  });

  it('preserves report wording when a handled case is reopened or an observed action is undone', () => {
    const result = buildDetectionResult({ triggerSource: DetectionType.USER_REPORT });
    const embed = builder.createSuspiciousUserEmbed(
      buildMember(),
      result,
      buildVerificationEvent({ status: VerificationStatus.VERIFIED }),
      []
    );
    builder.upsertResolvedCasePresentation(
      embed,
      buildVerificationEvent(),
      VerificationStatus.PENDING
    );
    expect(embed.data.title).toBe('Moderation Case Opened');
    expect(embed.data.description).toBe('<@user-1> has an open case awaiting moderator review.');
    const observed = builder.createObservedDetectionEmbed(buildMember(), result, []);
    builder.addObservedActionTakenField(
      observed,
      'opened a case',
      'admin-1',
      1800000000,
      AdminActionType.OPEN_CASE
    );
    builder.addObservedActionRevertedField(observed, 'undid the action', 'admin-1', 1800000100);
    expect(observed.data.description).toBe(
      '<@user-1> was reported by a user. No case was opened automatically.'
    );
  });

  it('preserves legacy report wording when undoing an observed action', () => {
    const embed = new EmbedBuilder().addFields(
      { name: 'User ID', value: 'user-1' },
      { name: 'Trigger', value: 'Flagged via user report: `scam DM`' }
    );
    builder.addObservedActionTakenField(
      embed,
      'opened a case',
      'admin-1',
      1800000000,
      AdminActionType.OPEN_CASE
    );
    builder.addObservedActionRevertedField(embed, 'undid the action', 'admin-1', 1800000100);
    expect(embed.data.description).toBe(
      '<@user-1> was reported by a user. No case was opened automatically.'
    );
  });

  it('shows both classifier results when they disagree', () => {
    const embed = builder.createObservedDetectionEmbed(
      buildMember(),
      buildDetectionResult({
        gptAnalysis: {
          result: 'OK',
          confidence: 0.2,
          reasons: [],
          reasonCodes: ['normal_context'],
          primarySignal: 'none',
          summary: 'Context looks normal.',
          model: 'gpt-5.4-mini',
          promptVersion: 'test',
          isFallback: false,
        },
        jevAnalysis: {
          result: 'SUSPICIOUS',
          suspiciousProbability: 0.91,
          reasonCodes: ['scam_link'],
          model: 'jev-1.13.0',
        },
      }),
      []
    );

    expect(getField(embed, 'Risk Analysis')).toContain(
      'Two checks: GPT did not flag; Jev flagged.'
    );
    expect(getField(embed, 'Risk Analysis')).toContain('Jev reason: scam_link');
  });

  it('shows both report and verification text verdicts to moderators', () => {
    const reportEmbed = builder.createObservedDetectionEmbed(
      buildMember(),
      buildDetectionResult({
        reportAiAnalysis: {
          gptResult: 'low_risk',
          gptSummary: 'No abuse found in the reported message.',
          jevAnalysis: {
            result: 'SUSPICIOUS',
            suspiciousProbability: 0.9,
            reasonCodes: ['scam_link'],
            model: 'jev-test',
          },
          result: 'needs_review',
          confidence: 0.9,
          summary: 'Needs moderator review.',
          reasonCodes: ['scam_link'],
          evidenceCategories: [],
          concerns: [],
          recommendedAction: 'manual_review',
          analyzedImageCount: 0,
          model: 'gpt-test',
          promptVersion: 'report-test',
          isFallback: false,
        },
      }),
      []
    );
    expect(getField(reportEmbed, 'Report Triage')).toContain('GPT did not flag; Jev flagged');
    expect(getField(reportEmbed, 'Report Triage')).toContain(
      'No abuse found in the reported message.'
    );
    expect(getField(reportEmbed, 'Report Triage')).toContain('Jev reason: scam_link');

    const replyEmbed = new EmbedBuilder();
    builder.upsertThreadAnalysisField(
      replyEmbed,
      {
        gptResult: 'likely_legitimate',
        gptSummary: 'The member answered the questions directly.',
        jevAnalysis: {
          result: 'UNAVAILABLE',
          suspiciousProbability: null,
          reasonCodes: [],
          model: 'jev-test',
        },
        result: 'likely_legitimate',
        confidence: 0.8,
        summary: 'The member answered the questions directly.',
        reasonCodes: [],
        legitimacySignals: [],
        suspicionSignals: [],
        recommendedAction: 'manual_review',
        model: 'gpt-test',
        promptVersion: 'reply-test',
        isFallback: false,
      },
      1
    );
    expect(
      getField(replyEmbed, NotificationPresentationBuilder.THREAD_ANALYSIS_FIELD_NAME)
    ).toContain('GPT did not flag; Jev unavailable');
    expect(
      getField(replyEmbed, NotificationPresentationBuilder.THREAD_ANALYSIS_FIELD_NAME)
    ).toContain('The member answered the questions directly.');
  });

  it('formats case thread links and newest-first detection history labels', () => {
    const embed = builder.createSuspiciousUserEmbed(
      buildMember(),
      buildDetectionResult({ triggerSource: DetectionType.ADMIN_FLAG, triggerContent: 'triage' }),
      buildVerificationEvent({
        thread_id: 'thread-1',
        private_evidence_thread_id: 'evidence-thread-1',
        status: VerificationStatus.VERIFIED,
        resolved_by: 'admin-1',
      }),
      [
        buildDetectionEvent({
          id: 'older',
          detection_type: DetectionType.SUSPICIOUS_CONTENT,
          detected_at: new Date('2026-01-01T00:00:00Z'),
        }),
        buildDetectionEvent({
          id: 'newer',
          detection_type: DetectionType.ROLE_INTAKE,
          detected_at: new Date('2026-01-04T00:00:00Z'),
          message_id: 'message-1',
          channel_id: 'channel-1',
        }),
      ]
    );

    expect(getField(embed, 'Trigger')).toBe('Admin flag: triage');
    expect(getField(embed, 'User')).toBe(
      '<@user-1> (Discord username: `test-user`; Display name: `Global Name`; Server nickname: `Server Nick`)'
    );
    expect(getField(embed, 'User ID')).toBe('user-1');
    expect(getField(embed, 'Case Threads')).toBe(
      'Verification/review thread: https://discord.com/channels/guild-1/thread-1 status: verified by <@admin-1>\n' +
        'Admin evidence thread: https://discord.com/channels/guild-1/evidence-thread-1'
    );
    expect(getField(embed, 'Detection History')).toContain('role intake');
    expect(getField(embed, 'Detection History')?.indexOf('role intake')).toBeLessThan(
      getField(embed, 'Detection History')?.indexOf('suspicious content') ?? Number.MAX_VALUE
    );
    expect(getField(embed, 'Detection History')).toContain(
      'message: https://discord.com/channels/guild-1/channel-1/message-1'
    );
  });

  it('updates latest admin action and appends action log entries', () => {
    const embed = new EmbedBuilder().addFields({
      name: 'Detection Confidence',
      value: 'High',
      inline: true,
    });

    builder.upsertAdminActionLog(
      embed,
      AdminActionType.VERIFY,
      'admin-1',
      1_800_000_000,
      undefined,
      true
    );
    builder.upsertAdminActionLog(
      embed,
      AdminActionType.BAN,
      'admin-2',
      1_800_000_100,
      undefined,
      true
    );

    expect(embed.data.color).toBe(0x000000);
    expect(embed.data.title).toBe('Case Handled: Banned');
    expect(embed.data.fields?.map((field) => field.name)).toEqual([
      'Resolution',
      'Detection Confidence',
      'Latest Admin Action',
      'Action Log',
    ]);
    expect(getField(embed, 'Resolution')).toBe(
      'Banned by <@admin-2> at <t:1800000100:F>\nNo further moderator action is pending.'
    );
    expect(getField(embed, 'Latest Admin Action')).toBe('Banned by <@admin-2> at <t:1800000100:F>');
    expect(getField(embed, 'Action Log')).toBe('• Verified by <@admin-1> at <t:1800000000:F>');
  });

  it('fronts handled status when rendering resolved case notifications', () => {
    const embed = builder.createSuspiciousUserEmbed(
      buildMember(),
      buildDetectionResult(),
      buildVerificationEvent({
        status: VerificationStatus.BANNED,
        resolved_by: 'admin-1',
        resolved_at: new Date('2026-01-05T00:00:00Z'),
      }),
      []
    );

    expect(embed.data.title).toBe('Case Handled: Banned');
    expect(embed.data.description).toBe(
      '<@user-1> has been handled. No further moderator action is pending.'
    );
    expect(embed.data.fields?.[0].name).toBe('Resolution');
    expect(getField(embed, 'Resolution')).toBe(
      'Banned by <@admin-1> at <t:1767571200:F>\nNo further moderator action is pending.'
    );
  });

  it('fronts departed membership when rendering pending case notifications', () => {
    const embed = builder.createSuspiciousUserEmbed(
      buildMember(),
      buildDetectionResult(),
      buildVerificationEvent({
        metadata: {
          membership_state: 'left_or_removed',
          member_left_at: '2026-01-05T00:00:00.000Z',
        },
      }),
      []
    );

    expect(embed.data.title).toBe('Member Left Server');
    expect(embed.data.color).toBe(0xffc107);
    expect(embed.data.description).toContain(
      'left or was removed while this case is still pending'
    );
    expect(getField(embed, 'Membership')).toContain('Left or removed at <t:1767571200:F>');
  });

  it('clears stale handled presentation when refreshing a pending case', () => {
    const embed = new EmbedBuilder()
      .setTitle('Case Handled: Verified')
      .setDescription('<@user-1> has been handled. No further moderator action is pending.')
      .setColor(0x00ff00)
      .addFields(
        {
          name: 'Resolution',
          value:
            'Verified by <@admin-1> at <t:1767571200:F>\nNo further moderator action is pending.',
          inline: false,
        },
        { name: 'User ID', value: 'user-1', inline: true },
        { name: 'Trigger', value: 'Flagged via user report: `scam DM`', inline: false },
        { name: 'Latest Admin Action', value: 'Reopened by <@admin-2>', inline: false },
        { name: 'Action Log', value: 'Reopened by <@admin-2>', inline: false }
      );

    builder.upsertResolvedCasePresentation(
      embed,
      buildVerificationEvent({ status: VerificationStatus.PENDING }),
      VerificationStatus.PENDING
    );

    expect(embed.data.title).toBe('User Report Submitted');
    expect(embed.data.description).toBe('<@user-1> has an open case awaiting moderator review.');
    expect(embed.data.color).toBe(0xff0000);
    expect(getField(embed, 'Resolution')).toBeUndefined();
    expect(getField(embed, 'Latest Admin Action')).toBe('Reopened by <@admin-2>');
    expect(getField(embed, 'Action Log')).toBe('Reopened by <@admin-2>');
  });

  it('uses specific pending titles for reports and admin-opened cases', () => {
    const reportEmbed = builder.createSuspiciousUserEmbed(
      buildMember(),
      buildDetectionResult({ triggerSource: DetectionType.USER_REPORT }),
      buildVerificationEvent(),
      []
    );
    const adminCaseEmbed = builder.createSuspiciousUserEmbed(
      buildMember(),
      buildDetectionResult({ triggerSource: DetectionType.ADMIN_CASE }),
      buildVerificationEvent(),
      []
    );

    expect(reportEmbed.data.title).toBe('Moderation Case Opened');
    expect(adminCaseEmbed.data.title).toBe('Admin Review Case Opened');
  });

  it('formats observed admin and role-intake triggers', () => {
    const adminCaseEmbed = builder.createObservedDetectionEmbed(
      buildMember(),
      buildDetectionResult({ triggerSource: DetectionType.ADMIN_CASE, triggerContent: '' }),
      []
    );
    const roleIntakeEmbed = builder.createObservedDetectionEmbed(
      buildMember(),
      buildDetectionResult({
        triggerSource: DetectionType.ROLE_INTAKE,
        triggerContent: 'new role',
      }),
      []
    );

    expect(getField(adminCaseEmbed, 'Trigger')).toBe(
      'Observed via admin-opened case: Manual review'
    );
    expect(getField(roleIntakeEmbed, 'Trigger')).toBe('Observed via role intake: new role');
  });

  it('formats report intake reporter identity with mention and text identifiers', () => {
    const embed = builder.createReportIntakeStartedEmbed(buildMember(), {
      id: 'thread-1',
      url: 'https://discord.com/channels/guild-1/thread-1',
    } as ThreadChannel);

    expect(getField(embed, 'Reporter')).toBe(
      '<@user-1> (Discord username: `test-user`; Display name: `Global Name`; Server nickname: `Server Nick`)'
    );
  });
});
