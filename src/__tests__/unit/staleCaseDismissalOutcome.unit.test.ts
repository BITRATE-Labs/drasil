import type { RoleGateRoleResult } from '@drasil/application';
import type { Guild } from 'discord.js';
import { VerificationStatus, type VerificationEvent } from '../../repositories/types';
import {
  classifyDismissal,
  observeMember,
  type DismissalEvidence,
} from '../../services/staleCaseDismissal/outcome';
import { buildPendingCase } from './caseReviewReminderServiceTestHarness';

const startedAt = new Date('2026-12-01T00:00:00.000Z');
const later = new Date('2026-12-01T00:00:05.000Z').toISOString();
const closed = (metadata: Record<string, unknown> | null = null): VerificationEvent => ({
  ...buildPendingCase(startedAt, metadata as VerificationEvent['metadata']),
  status: VerificationStatus.CLOSED_NO_ACTION,
});
const restore = (status: string, restoredRoleIds: string[] = [], at = later) => ({
  role_quarantine: { restore: { status, restored_role_ids: restoredRoleIds, at } },
});
const gate = (status: RoleGateRoleResult['status'], roleId = 'access'): RoleGateRoleResult => ({
  roleId,
  roleName: null,
  operation: 'add_member_access',
  status,
  message: '',
});
const evidence = (overrides: Partial<DismissalEvidence> = {}): DismissalEvidence => ({
  before: { kind: 'present', roleIds: ['case-role', 'member'] },
  after: { kind: 'present', roleIds: ['member'] },
  caseRoleId: 'case-role',
  closeError: null,
  cases: [closed()],
  startedAt,
  roleGate: { results: [], warnings: [] },
  activeSnapshot: false,
  ...overrides,
});

describe('observing member access', () => {
  const guild = (fetch: jest.Mock): Guild => ({ members: { fetch } }) as unknown as Guild;

  it('force-fetches the member and reads live roles', async () => {
    const fetch = jest.fn().mockResolvedValue({ roles: { cache: new Map([['role-1', {}]]) } });
    await expect(observeMember(guild(fetch), 'user-1')).resolves.toEqual({
      kind: 'present',
      roleIds: ['role-1'],
    });
    expect(fetch).toHaveBeenCalledWith({ user: 'user-1', force: true });
  });

  it('treats only Unknown Member as departure', async () => {
    const unknown = jest.fn().mockRejectedValue(Object.assign(new Error('gone'), { code: 10007 }));
    const transient = jest.fn().mockRejectedValue(new Error('503 Service Unavailable'));
    await expect(observeMember(guild(unknown), 'user-1')).resolves.toEqual({ kind: 'absent' });
    await expect(observeMember(guild(transient), 'user-1')).resolves.toEqual({
      kind: 'unavailable',
      error: '503 Service Unavailable',
    });
  });
});

describe('classifying an automated close', () => {
  it('reports restored access when the case role is gone and restoration is confirmed', () => {
    const result = classifyDismissal(
      evidence({
        after: { kind: 'present', roleIds: ['member', 'restored', 'access'] },
        cases: [closed(restore('restored', ['restored']))],
        roleGate: { results: [gate('added')], warnings: [] },
      })
    );
    expect(result.outcome).toBe('access_restored');
  });

  it('reports already unrestricted when nothing needed restoring', () => {
    const result = classifyDismissal(
      evidence({ before: { kind: 'present', roleIds: ['member'] } })
    );
    expect(result.outcome).toBe('already_unrestricted');
  });

  it('reports a member absent before the close as departed', () => {
    expect(classifyDismissal(evidence({ before: { kind: 'absent' } })).outcome).toBe('departed');
  });

  it('reports a member who left during the close as departed', () => {
    const result = classifyDismissal(evidence({ after: { kind: 'absent' } }));
    expect(result).toEqual({
      outcome: 'departed',
      detail: expect.objectContaining({ left_during_close: true }),
    });
  });

  it('reports unknown when the after-state cannot be observed', () => {
    const result = classifyDismissal(
      evidence({ after: { kind: 'unavailable', error: 'timeout' } })
    );
    expect(result.outcome).toBe('unknown');
  });

  it('reports failure when the case role is still applied', () => {
    const result = classifyDismissal(
      evidence({ after: { kind: 'present', roleIds: ['case-role'] } })
    );
    expect(result).toEqual({
      outcome: 'failed',
      detail: expect.objectContaining({ case_role_present: true, case_open: false }),
    });
  });

  it.each([
    ['partial restoration', restore('partially_restored', ['restored']), [], ['restored']],
    ['restoration held by another case', restore('held_pending_case'), [], ['member']],
    ['a failed role-gate entry', null, [gate('failed')], ['member']],
    ['a reported role missing from Discord', restore('restored', ['restored']), [], ['member']],
  ])('reports partial access for %s', (_label, metadata, results, roleIds) => {
    const result = classifyDismissal(
      evidence({
        after: { kind: 'present', roleIds },
        cases: [closed(metadata)],
        roleGate: { results, warnings: [] },
      })
    );
    expect(result.outcome).toBe('partial');
  });

  it('ignores restoration records from an earlier close of the same case', () => {
    const stale = restore('partially_restored', ['restored'], '2026-11-01T00:00:00.000Z');
    expect(classifyDismissal(evidence({ cases: [closed(stale)] })).outcome).toBe('access_restored');
  });

  it('reports a close that threw before closing the case as failed with the case open', () => {
    const result = classifyDismissal(
      evidence({
        closeError: 'Account quarantine started',
        cases: [buildPendingCase(startedAt)],
        after: { kind: 'present', roleIds: ['case-role'] },
      })
    );
    expect(result).toEqual({
      outcome: 'failed',
      detail: expect.objectContaining({ case_open: true, case_role_present: true }),
    });
  });

  it('reports a close that threw after closing the case as failed with the case closed', () => {
    const result = classifyDismissal(
      evidence({
        closeError: 'Failed to remove case role',
        after: { kind: 'present', roleIds: ['case-role'] },
      })
    );
    expect(result).toEqual({
      outcome: 'failed',
      detail: expect.objectContaining({ case_open: false, case_role_present: true }),
    });
  });

  it('reports partial access when the restore threw and left only an action failure', () => {
    const result = classifyDismissal(
      evidence({
        cases: [
          closed({
            action_failures: [
              { action: 'role_quarantine', message: 'Missing Permissions', at: later },
            ],
          }),
        ],
      })
    );
    expect(result).toEqual({
      outcome: 'partial',
      detail: expect.objectContaining({ restore_failure_recorded: true }),
    });
  });

  it('ignores a restore failure recorded before this attempt', () => {
    const earlier = { action: 'role_quarantine', message: 'old', at: '2026-11-01T00:00:00.000Z' };
    expect(
      classifyDismissal(evidence({ cases: [closed({ action_failures: [earlier] })] })).outcome
    ).toBe('access_restored');
  });

  it('reports partial access while a role snapshot is still active', () => {
    expect(classifyDismissal(evidence({ activeSnapshot: true }))).toEqual({
      outcome: 'partial',
      detail: expect.objectContaining({ snapshot_active: true }),
    });
  });

  it('reports unknown access when the snapshot lookup failed', () => {
    expect(classifyDismissal(evidence({ activeSnapshot: null }))).toEqual({
      outcome: 'unknown',
      detail: expect.objectContaining({ snapshot_lookup_failed: true }),
    });
  });

  it('reports restored access when no snapshot existed and the case role was removed', () => {
    expect(classifyDismissal(evidence({ activeSnapshot: false, cases: [closed()] })).outcome).toBe(
      'access_restored'
    );
  });

  it('reports access as unconfirmed when the role gate did not run', () => {
    expect(classifyDismissal(evidence({ roleGate: null }))).toMatchObject({
      outcome: 'unknown',
      detail: { role_gate_unconfirmed: true },
    });
  });

  it('reports a partial restoration when the role gate warned about its configuration', () => {
    const roleGate = {
      results: [],
      warnings: ['Configured member access role 1 no longer exists.'],
    };

    expect(classifyDismissal(evidence({ roleGate }))).toMatchObject({
      outcome: 'partial',
      detail: { role_gate_warnings: 1 },
    });
  });

  it('reports access as unconfirmed when the case could not be read back after the close', () => {
    expect(classifyDismissal(evidence({ cases: [null] }))).toMatchObject({
      outcome: 'unknown',
      detail: { case_lookup_failed: true },
    });
  });
});
