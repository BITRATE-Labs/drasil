import { describe, expect, it } from 'vitest';
import {
  formatCaseAction,
  memberHeading,
  detectionReasonText,
  detectionSignal,
  formatCaptchaHistoryEntry,
  formatConfidence,
  confidenceStatusClass,
  formatDetectionType,
  formatPresenceState,
  formatSurfaceKind,
  formatUtc,
  moderationOutcomeStatusClass,
  presenceStatusClass,
} from './casePresentation';

describe('casePresentation', () => {
  it('only shortens a missing name when the fallback matches this account', () => {
    const id = '920000000000007426';
    for (const label of [id, 'Target ' + id])
      expect(memberHeading(label, id)).toBe('Member ending in 7426');
    for (const label of [
      'River Fern',
      'Target current member',
      '920000000000000032',
      'River ' + id,
    ])
      expect(memberHeading(label, id)).toBe(label);
    expect(memberHeading('Target not confirmed', null)).toBe('Target not confirmed');
  });
  it('shows event content without elevating a role or a report to a risk score', () => {
    for (const type of ['user_report', 'honeypot_role', 'admin_case', 'role_intake'])
      expect(detectionSignal(type, 1)).toBeNull();
    expect(detectionSignal('suspicious_content', 0.78)).toBe(0.78);
    expect(
      detectionReasonText(
        'honeypot_role',
        'Configured honeypot role Giveaway (123456789012345678) was assigned.'
      )
    ).toBe('Assigned the trap role “Giveaway”.');
    expect(
      detectionReasonText(
        'honeypot_role',
        'Configured honeypot role 123456789012345678 was assigned.'
      )
    ).toBe('A trap role was assigned.');
    const words = 'First line\n123456789012345678 from their reply.';
    const reason = 'Reported by user 987654321012345678. Reason: ' + words;
    expect(detectionReasonText('user_report', reason)).toBe(words);
    expect(detectionReasonText('suspicious_content', reason)).toBe(reason);
    expect(detectionReasonText('user_report', words)).toBe(words);
  });
  it('formats explicit active-case labels', () => {
    expect(formatCaseAction('ban_by_id')).toBe('Ban by ID');
    expect(formatCaseAction('reopen_case')).toBe('Reopen Case');
    expect(formatCaseAction('refresh_notification')).toBe('Refresh Notification');
    expect(formatPresenceState('left_or_removed')).toBe('Left or removed');
    expect(presenceStatusClass('banned')).toBe('status error');
    expect(presenceStatusClass('in_server')).toBe('status info');
    expect(moderationOutcomeStatusClass('restricted')).toBe('status warning');
    expect(formatSurfaceKind('source_message')).toBe('Open Source Message');
  });

  it('formats case metadata for display', () => {
    expect(formatDetectionType('gpt_analysis')).toBe('Content analysis');
    expect(formatDetectionType('honeypot_role')).toBe('Trap role');
    expect(formatDetectionType('user_report')).toBe('Member report');
    expect(formatDetectionType('report_ai_id')).toBe('Report AI ID');
    expect(formatConfidence(0.914)).toBe('High');
    expect(confidenceStatusClass(0.914)).toBe('status confidence-high');
    expect(confidenceStatusClass(0.6)).toBe('status confidence-medium');
    expect(confidenceStatusClass(0.2)).toBe('status confidence-low');
    expect(formatConfidence(null)).toBe('No Signal');
    expect(formatUtc(null)).toBe('Unknown');
    expect(formatUtc('not-a-date')).toBe('Unknown');
  });

  it('distinguishes current CAPTCHA status from persisted generation outcomes', () => {
    const entry = {
      method: 'discord_image' as const,
      methodRevision: 2,
      generation: 1,
      requestSource: 'moderator' as const,
      passEffect: 'evidence_only' as const,
      caseRevisionAtIssue: 0,
      requestedBy: 'moderator-1',
      requestedAt: '2026-06-03T00:00:00.000Z',
      presentedAt: '2026-06-03T00:01:00.000Z',
      outcome: null,
      outcomeAt: null,
      deliveryErrorCode: null,
      bypassedBy: null,
      bypassedAt: null,
      bypassReason: null,
    };

    expect(formatCaptchaHistoryEntry(entry, 'passed')).toContain('outcome passed');
    expect(formatCaptchaHistoryEntry(entry)).toContain('Discord image CAPTCHA. Method revision 2.');
    expect(formatCaptchaHistoryEntry(entry)).toContain('outcome no outcome recorded');
    expect(formatCaptchaHistoryEntry(entry)).toContain('moderator notice updated');
  });
});
