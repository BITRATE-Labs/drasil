import { EmbedBuilder } from 'discord.js';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
} from '../../repositories/types';
import { VERIFICATION_ACTION_FAILURES_METADATA_KEY } from '../../utils/verificationActionFailures';
import {
  buildVerificationEvent,
  getField,
  buildMember,
  buildDetectionResult,
  setupNotificationPresentation,
} from './notificationPresentationBuilderTestHarness';

function incompleteQuarantine() {
  return {
    case_kind: CaseKind.COMPROMISED_ACCOUNT,
    attention_state: CaseAttentionState.REVIEW_REQUIRED,
    containment_status: CaseContainmentStatus.INCOMPLETE,
  };
}

describe('NotificationPresentationBuilder (unit)', () => {
  const { builder } = setupNotificationPresentation();

  it('keeps user-facing case prompts behind the compact admin actions entry point', () => {
    const row = builder.createActionRow('user-1');
    const buttons = row.toJSON().components as Array<{ label?: string; custom_id?: string }>;

    expect(buttons.map((button) => button.label)).toEqual(['Admin Actions']);
    expect(buttons[0].custom_id).toBe('admin_actions:m:c:user-1');
  });

  it('adds primary admin actions and optional web links to admin notification rows', () => {
    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
    delete process.env.NEXT_PUBLIC_APP_URL;

    const caseRows = builder.createAdminNotificationActionRows('user-1', {
      guildId: 'guild-1',
      verificationEventId: 'ver-1',
    });
    const observedRows = builder.createObservedActionRows('user-1', 'det-1', 'guild-1');
    const observedReportRows = builder.createObservedActionRows('user-1', 'det-1', 'guild-1', {
      kind: 'report',
    });

    const caseButtons = caseRows.flatMap(
      (row) => row.toJSON().components as Array<{ label?: string; url?: string }>
    );
    const observedButtons = observedRows.flatMap(
      (row) =>
        row.toJSON().components as Array<{
          label?: string;
          custom_id?: string;
          url?: string;
        }>
    );
    const observedReportButtons = observedReportRows.flatMap(
      (row) =>
        row.toJSON().components as Array<{
          label?: string;
          custom_id?: string;
          url?: string;
        }>
    );

    expect(caseButtons.map((button) => button.label)).toEqual([
      'Verify',
      'Ban...',
      'Close',
      'Other Actions',
      'Web Case',
    ]);
    expect(caseButtons[4]).toMatchObject({
      url: 'https://drasilbot.com/admin/guild/guild-1/cases/ver-1',
    });
    expect(observedButtons.map((button) => button.label)).toEqual([
      'Open Case',
      'Ban...',
      'Dismiss',
      'Other Actions',
      'Web Queue',
    ]);
    expect(observedReportButtons.map((button) => button.label)).toEqual([
      'Open Case',
      'Ban...',
      'Close Report',
      'Other Actions',
      'Web Queue',
    ]);
    expect(observedButtons[2].custom_id).toBe('observed:dismiss:user-1:det-1');
    expect(observedReportButtons[2].custom_id).toBe('observed:close_report:user-1:det-1');
    expect(observedButtons[4]).toMatchObject({
      url: 'https://drasilbot.com/admin/guild/guild-1/inbox',
    });
  });

  it('uses departed-case admin notification rows with ban-by-id actions', () => {
    const rows = builder.createAdminNotificationActionRows('user-1', {
      guildId: 'guild-1',
      verificationEventId: 'ver-1',
      verificationStatus: VerificationStatus.PENDING,
      caseMembershipState: 'left_or_removed',
    });
    const buttons = rows.flatMap(
      (row) => row.toJSON().components as Array<{ label?: string; custom_id?: string }>
    );

    expect(buttons.map((button) => button.label)).toEqual([
      'History',
      'Ban by ID...',
      'Close',
      'Other Actions',
    ]);
    expect(buttons.map((button) => button.custom_id)).toEqual([
      'history_user-1',
      'ban_user-1',
      'close_user-1',
      'admin_actions:m:c:user-1:_:ver-1',
    ]);
  });

  it('removes close actions from parked quarantine notification rows', () => {
    const rows = builder.createAdminNotificationActionRows('user-1', {
      verificationStatus: VerificationStatus.PENDING,
      caseAttentionState: CaseAttentionState.PARKED,
    });
    const buttons = rows.flatMap(
      (row) => row.toJSON().components as Array<{ label?: string; custom_id?: string }>
    );

    expect(buttons.map((button) => button.label)).toEqual(['Verify', 'Ban...', 'Other Actions']);
    expect(buttons.map((button) => button.custom_id)).not.toContain('close_user-1');
  });

  it.each(['in_server', 'left_or_removed'] as const)(
    'removes close actions from incomplete compromised notification rows when membership is %s',
    (caseMembershipState) => {
      const rows = builder.createAdminNotificationActionRows('user-1', {
        verificationStatus: VerificationStatus.PENDING,
        caseKind: CaseKind.COMPROMISED_ACCOUNT,
        caseAttentionState: CaseAttentionState.REVIEW_REQUIRED,
        caseMembershipState,
      });
      const buttons = rows.flatMap(
        (row) => row.toJSON().components as Array<{ label?: string; custom_id?: string }>
      );

      expect(buttons.map((button) => button.label)).not.toContain('Close');
      expect(buttons.map((button) => button.custom_id)).not.toContain('close_user-1');
      expect(buttons.map((button) => button.label)).toContain('Other Actions');
    }
  );

  it('renders incomplete quarantine blockers prominently in notifications', () => {
    const embed = new EmbedBuilder().setTitle('Suspicious User');
    builder.upsertAccountQuarantinePresentation(
      embed,
      buildVerificationEvent({
        ...incompleteQuarantine(),
        metadata: {
          account_quarantine: {
            removed_role_ids: ['role-1'],
            retained_roles: [{ role_id: 'role-2' }],
            failed_removals: [{ role_id: 'role-3' }],
            member_bypasses: [{ channel_id: 'channel-1' }],
          },
        },
      })
    );

    expect(embed.data.title).toBe('Account Quarantine Needs Review');
    expect(getField(embed, 'Account Quarantine')).toContain('Containment is incomplete');
    expect(getField(embed, 'Account Quarantine')).toContain('Removed roles: 1');
    expect(getField(embed, 'Account Quarantine')).toContain('Permission bypasses: 1');
  });

  it('renders partial-failure details in the persistent quarantine notification', () => {
    const embed = new EmbedBuilder().setTitle('Suspicious User');
    builder.upsertAccountQuarantinePresentation(
      embed,
      buildVerificationEvent({
        ...incompleteQuarantine(),
        metadata: {
          account_quarantine: {
            result: 'failed',
            failure_stage: 'case_role_assignment',
            error: 'Missing permissions',
            removed_role_ids: ['role-1'],
          },
        },
      })
    );

    expect(getField(embed, 'Account Quarantine')).toContain(
      'Containment attempt failed during case role assignment: Missing permissions'
    );
    expect(getField(embed, 'Account Quarantine')).toContain('Removed roles: 1');
  });

  it('collapses observed action rows after an observed alert is actioned', () => {
    const rows = builder.createObservedActionRows('user-1', 'det-1', 'guild-1', {
      actioned: true,
    });
    const buttons = rows.flatMap(
      (row) => row.toJSON().components as Array<{ label?: string; custom_id?: string }>
    );

    expect(buttons.map((button) => button.label)).toEqual(['Other Actions']);
    expect(buttons[0].custom_id).toBe('admin_actions:m:o:user-1:det-1');
  });

  it('uses resolved-case admin notification rows after a case is handled', () => {
    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';

    const rows = builder.createAdminNotificationActionRows('user-1', {
      guildId: 'guild-1',
      verificationEventId: 'ver-1',
      verificationStatus: VerificationStatus.VERIFIED,
    });
    const buttons = rows.flatMap(
      (row) => row.toJSON().components as Array<{ label?: string; custom_id?: string }>
    );

    expect(buttons.map((button) => button.label)).toEqual([
      'Reopen',
      'History',
      'Other Actions',
      'Web Case',
    ]);
    expect(buttons[0].custom_id).toBe('reopen_user-1');
  });

  it.each([
    {
      action: 'thread',
      message: 'membership_screening_pending',
      title: 'Case thread setup failed',
      summary:
        'Member must complete server screening, then run case repair. Moderator actions remain available.',
    },
    {
      action: 'thread',
      message: 'parent_channel_access_denied',
      title: 'Case thread setup failed',
      summary:
        'Member cannot view the case channel. Check case-role channel permissions, then run case repair.',
    },
    {
      action: 'thread',
      message: 'parent_channel_access_pending',
      title: 'Case thread setup failed',
      summary: 'Discord channel access may still be updating. Run case repair shortly.',
    },
    {
      action: 'thread',
      message: 'parent_channel_access_unverified',
      title: 'Case thread setup failed',
      summary: 'Check bot and member access to the case channel, then run case repair.',
    },
    {
      action: 'case_role',
      message: 'missing_permissions',
      title: 'Case role assignment failed',
      summary: 'If unresolved, check bot permissions and role hierarchy, then run case repair.',
    },
    {
      action: 'persistence',
      message: 'persistence_failed',
      title: 'Case update failed',
      summary: 'Check bot logs for details.',
    },
    {
      action: 'thread',
      message:
        'Discord denied adding user-1 to the private verification thread because the user is still pending Discord membership screening/onboarding for this server. ' +
        'Pending members cannot be added to private threads even when the case role and parent-channel permissions look correct. ' +
        'Have the user complete server screening/onboarding, then run case repair; until then, use moderator-only case actions. Original Discord error: Missing Access',
      title: 'Case thread setup failed',
      summary:
        'Member must complete server screening, then run case repair. Moderator actions remain available.',
    },
    {
      action: 'thread',
      message:
        'Discord denied adding user-1 to the private verification thread because the user cannot currently view parent channel channel-1. Original Discord error: Missing Access',
      title: 'Case thread setup failed',
      summary:
        'Member cannot view the case channel. Check case-role channel permissions, then run case repair.',
    },
    {
      action: 'thread',
      message:
        "Discord denied adding user-1 to the private verification thread after role and channel access refreshes. This usually means Discord has not propagated the user's parent-channel access yet, not that the bot lost access. Run case repair after propagation. Original Discord error: Missing Access",
      title: 'Case thread setup failed',
      summary: 'Discord channel access may still be updating. Run case repair shortly.',
    },
    {
      action: 'case_role',
      message: 'Missing Permissions',
      title: 'Case role assignment failed',
      summary: 'If unresolved, check bot permissions and role hierarchy, then run case repair.',
    },
    {
      action: 'restrict',
      message: 'Missing Access',
      title: 'Case role assignment failed',
      summary: 'If unresolved, check bot permissions and role hierarchy, then run case repair.',
    },
    {
      action: 'private_evidence_thread',
      message: 'Missing thread permissions',
      title: 'Admin evidence thread setup failed',
      summary: 'Check bot permissions and role hierarchy.',
    },
    {
      action: 'role_quarantine',
      message: 'Unexpected provider diagnostic. '.repeat(100),
      title: 'Role quarantine attempt failed',
      summary: 'Check bot logs for details.',
    },
    {
      action: 'thread',
      message:
        'Parent-channel access could not be verified. Original Discord error: Missing Access',
      title: 'Case thread setup failed',
      summary: 'Check bot and member access to the case channel, then run case repair.',
    },
  ])(
    'summarizes $action failure ($title) without exposing raw diagnostics',
    ({ action, message, title, summary }) => {
      const verificationEvent = buildVerificationEvent({
        metadata: {
          [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: [
            { action, message, at: '2026-01-01T00:00:00Z' },
          ],
        },
      });
      const originalMetadata = JSON.stringify(verificationEvent.metadata);
      const initialEmbed = builder.createSuspiciousUserEmbed(
        buildMember(),
        buildDetectionResult(),
        verificationEvent,
        []
      );
      const refreshedEmbed = new EmbedBuilder();
      builder.upsertVerificationActionFailureField(refreshedEmbed, verificationEvent);

      for (const embed of [initialEmbed, refreshedEmbed]) {
        const value = getField(embed, 'Moderation Action Warning');
        expect(value).toBe('**' + title + '** <t:1767225600:R>\n' + summary + '\n\nCase saved.');
        expect(value).not.toContain(message);
        expect(value).not.toContain('Original Discord error');
        expect(value).not.toContain('Warning:');
      }
      expect(JSON.stringify(verificationEvent.metadata)).toBe(originalMetadata);
    }
  );

  it.each(['failed', 'unknown', 'kicked'] as const)(
    'shows the case kick %s snapshot alongside independent thread warnings',
    (outcome) => {
      const event = buildVerificationEvent({
        metadata: {
          automatic_moderation_response: {
            action: 'kick',
            outcome,
            attention: 'required',
            caseId: '11111111-1111-4111-8111-111111111111',
            updatedAt: '2026-11-12T00:00:00Z',
            failures: [
              {
                step: outcome === 'kicked' ? 'persistence' : 'kick',
                code:
                  outcome === 'kicked'
                    ? 'persistence_failed'
                    : outcome === 'unknown'
                      ? 'kick_outcome_unknown'
                      : 'kick_rejected',
              },
            ],
          },
          action_failures: [
            {
              action: 'thread',
              message: 'membership_screening_pending',
              at: '2026-11-12T00:00:00Z',
            },
          ],
        },
      });
      const embed = builder.createSuspiciousUserEmbed(
        buildMember(),
        buildDetectionResult(),
        event,
        []
      );
      const warning = getField(embed, 'Moderation Action Warning');
      expect(warning).toContain(
        outcome === 'failed'
          ? 'Automatic kick failed.'
          : outcome === 'unknown'
            ? 'Kick outcome could not be confirmed.'
            : 'Member kicked.'
      );
      expect(warning).toContain('Member must complete server screening');
      expect(warning).not.toContain('Notification delivery failed');
    }
  );

  it('keeps only the latest three warnings and omits invalid timestamps', () => {
    const embed = new EmbedBuilder();
    builder.upsertVerificationActionFailureField(
      embed,
      buildVerificationEvent({
        metadata: {
          [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: [
            { action: 'role_quarantine', message: 'old failure', at: 'invalid' },
            { action: 'case_role', message: 'failure', at: 'invalid' },
            { action: 'private_evidence_thread', message: 'failure', at: 'invalid' },
            { action: 'thread', message: 'failure', at: 'invalid' },
          ],
        },
      })
    );

    const value = getField(embed, 'Moderation Action Warning');
    expect(value).not.toContain('Role quarantine');
    expect(value).not.toContain('<t:');
    expect(value?.match(/check bot logs/gi)).toHaveLength(3);
    expect(value?.length).toBeLessThan(1024);
  });

  it('adds and removes moderation action failure warnings', () => {
    const embed = new EmbedBuilder();

    builder.upsertVerificationActionFailureField(
      embed,
      buildVerificationEvent({
        metadata: {
          [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: [
            {
              action: 'private_evidence_thread',
              at: '2026-01-01T00:00:00Z',
              message: 'Missing thread permissions',
            },
          ],
        },
      })
    );

    expect(getField(embed, 'Moderation Action Warning')).toContain(
      'Admin evidence thread setup failed'
    );

    builder.upsertVerificationActionFailureField(embed, buildVerificationEvent({ metadata: {} }));

    expect(getField(embed, 'Moderation Action Warning')).toBeUndefined();
  });
});
