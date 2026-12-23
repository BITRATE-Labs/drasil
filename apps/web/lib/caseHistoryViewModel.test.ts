import { describe, expect, it } from 'vitest';
import { fixtureResolvedCaseSummaries } from './caseFixtures';
import {
  buildVisibleHistoryExportText,
  getVisibleHistoryCases,
  historyActionLabel,
} from './caseHistoryViewModel';

describe('caseHistoryViewModel', () => {
  it('finds the labels shown in history and preserves internal search terms', () => {
    const [sample] = fixtureResolvedCaseSummaries();
    const item = {
      ...sample,
      latestDetectionType: 'honeypot_role',
      presenceState: 'left_or_removed',
    } as const;
    for (const value of ['Trap role', 'Left or removed', 'honeypot_role']) {
      expect(getVisibleHistoryCases([item], 'all', value, 'newest')).toEqual([item]);
    }
  });

  it('filters resolved cases by presence and search text', () => {
    const cases = fixtureResolvedCaseSummaries();

    const visibleCases = getVisibleHistoryCases(cases, 'banned', 'resolved ban', 'newest');

    expect(visibleCases).toEqual([
      expect.objectContaining({
        presenceState: 'banned',
        userIdentity: expect.objectContaining({ displayLabel: 'Resolved Ban' }),
      }),
    ]);
  });

  it('distinguishes a check from a staff decision in history, search and export', () => {
    const verified = {
      ...fixtureResolvedCaseSummaries()[0],
      status: 'verified',
      lastActionType: 'verify',
    } as const;
    const automatic = { ...verified, verificationSource: 'security_check' } as const;
    const manual = { ...verified, verificationSource: 'moderator' } as const;
    expect(historyActionLabel(verified)).toBe('Verified');
    expect(historyActionLabel({ ...automatic, lastActionType: 'ban' })).toBe('Ban');
    expect(
      getVisibleHistoryCases([automatic, manual, verified], 'all', 'by staff', 'newest')
    ).toEqual([manual]);
    expect(buildVisibleHistoryExportText('guild-1', [automatic, manual])).toMatch(
      /Verified automatically[\s\S]*Verified by staff/
    );
  });

  it('labels cases closed by the inactivity policy in history and export', () => {
    const closed = {
      ...fixtureResolvedCaseSummaries()[0],
      status: 'closed_no_action',
      closureSource: 'inactivity_policy',
    } as const;
    expect(historyActionLabel(closed)).toBe('Closed automatically after inactivity');
    expect(buildVisibleHistoryExportText('guild-1', [closed])).toContain(
      'Closed automatically after inactivity'
    );
  });

  it('does not rank the certainty of a submitted report above a scored concern', () => {
    const [source] = fixtureResolvedCaseSummaries();
    const report = { ...source, latestDetectionType: 'user_report', confidence: 1 };
    const scored = { ...source, latestDetectionType: 'suspicious_content', confidence: 0.65 };
    expect(getVisibleHistoryCases([report, scored], 'all', '', 'signal')).toEqual([scored, report]);
    expect(buildVisibleHistoryExportText('guild-1', [report])).toContain('No Signal');
  });

  it('sorts visible resolved cases by signal', () => {
    const cases = fixtureResolvedCaseSummaries();

    const visibleCases = getVisibleHistoryCases(cases, 'all', '', 'signal');

    expect(visibleCases[0]?.confidence).toBeGreaterThanOrEqual(visibleCases[1]?.confidence ?? 0);
  });

  it('builds a tab-separated visible history export packet', () => {
    const [firstCase] = fixtureResolvedCaseSummaries();

    const exportText = buildVisibleHistoryExportText('guild-1', [firstCase]);

    expect(exportText).toContain('case_id\tuser_id\tuser\tpresence');
    expect(exportText).toContain(firstCase.id);
    expect(exportText).toContain(`/admin/guild/guild-1/cases/${firstCase.id}`);
  });
});
