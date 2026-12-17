import { PermissionFlagsBits } from 'discord.js';
import { RoleQuarantineService } from '../../services/RoleQuarantineService';
import {
  CASE_ROLE_RELEASE_ATTEMPT_PREFIX,
  CASE_ROLE_RELEASE_LEASE_MS,
} from '../../utils/caseRoleRelease';
import {
  InMemoryRoleQuarantineSnapshotRepository,
  InMemoryVerificationEventRepository,
} from '../fakes/inMemoryRepositories';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import {
  createRole,
  createMember,
  createVerificationEvent,
  createConfigService,
  removedRoleSnapshot,
  quarantineService,
} from './roleQuarantineServiceTestHarness';

function parkedAccount(): VerificationEvent {
  return {
    ...createVerificationEvent(),
    case_kind: CaseKind.COMPROMISED_ACCOUNT,
    attention_state: CaseAttentionState.PARKED,
    containment_status: CaseContainmentStatus.CONTAINED,
  } as VerificationEvent;
}

function removedCaseRole() {
  const caseRole = createRole({ id: 'case-role' });
  const oldMember = createMember([caseRole], [caseRole]);
  const newMember = createMember([], [caseRole]);
  return { caseRole, oldMember, newMember };
}

function managedAdminRole() {
  return createRole({
    id: 'managed-role',
    managed: true,
    permissions: [PermissionFlagsBits.Administrator],
  });
}

function quarantineServiceWithModeOff() {
  return new RoleQuarantineService(
    createConfigService({ role_quarantine_mode: 'off' }),
    new InMemoryRoleQuarantineSnapshotRepository()
  );
}

describe('RoleQuarantineService (unit)', () => {
  it('removes newly gained removable roles while a case is active', async () => {
    const caseRole = createRole({ id: 'case-role' });
    const gainedRole = createRole({ id: 'gained-role', name: 'Apostle' });
    const oldMember = createMember([caseRole], [caseRole, gainedRole]);
    const newMember = createMember([caseRole, gainedRole], [caseRole, gainedRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const snapshot = await snapshots.create(removedRoleSnapshot('verification-1', 'original-role'));
    const verificationEventRepository = {
      patchMetadata: jest.fn().mockResolvedValue(createVerificationEvent()),
    };
    const service = new RoleQuarantineService(
      createConfigService({ role_quarantine_mode: 'on' }),
      snapshots,
      verificationEventRepository as any
    );

    const result = await service.enforceActiveCaseRoleUpdate(
      oldMember,
      newMember,
      createVerificationEvent()
    );

    expect(result.status).toBe('enforced');
    expect(result.snapshotId).toBe(snapshot.id);
    expect(result.addedRoleIds).toEqual(['gained-role']);
    expect(result.plannedRoleIds).toEqual(['gained-role']);
    expect(result.removedRoleIds).toEqual(['gained-role']);
    expect(newMember.roles.remove).toHaveBeenCalledWith(
      gainedRole,
      'Drasil active-case role quarantine for case verification-1'
    );
    expect(newMember.roles.cache.has('gained-role')).toBe(false);
    const updatedSnapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
    expect(updatedSnapshot?.removed_role_ids).toEqual(['original-role']);
    expect(updatedSnapshot?.metadata).toEqual(
      expect.objectContaining({
        active_case_role_updates: [
          expect.objectContaining({
            added_role_ids: ['gained-role'],
            removed_role_ids: ['gained-role'],
          }),
        ],
      })
    );
    expect(verificationEventRepository.patchMetadata).toHaveBeenCalledWith(
      'verification-1',
      {
        active_case_role_updates: [
          expect.objectContaining({
            added_role_ids: ['gained-role'],
            removed_role_ids: ['gained-role'],
          }),
        ],
      },
      { touchUpdatedAt: false }
    );
  });

  it('restores the required case role when it is removed from a parked account', async () => {
    const { caseRole, oldMember, newMember } = removedCaseRole();
    const service = new RoleQuarantineService(
      createConfigService({ role_quarantine_mode: 'off' }, 'replacement-case-role'),
      new InMemoryRoleQuarantineSnapshotRepository()
    );
    const parkedEvent = {
      ...parkedAccount(),
      quarantine_case_role_id: caseRole.id,
    } as VerificationEvent;

    const result = await service.enforceActiveCaseRoleUpdate(oldMember, newMember, parkedEvent);

    expect(newMember.roles.add).toHaveBeenCalledWith(
      caseRole,
      `Restore compromised-account quarantine for case ${parkedEvent.id}`
    );
    expect(newMember.roles.cache.has(caseRole.id)).toBe(true);
    expect(result.containmentRegressed).toBe(false);
  });

  it('does not restore the case role during a claimed verification release', async () => {
    const { oldMember, newMember } = removedCaseRole();
    const service = quarantineServiceWithModeOff();
    const parkedEvent = {
      ...parkedAccount(),
      quarantine_attempt_id: `${CASE_ROLE_RELEASE_ATTEMPT_PREFIX}attempt-1`,
      quarantine_lease_renewed_at: new Date(),
    } as VerificationEvent;

    const result = await service.enforceActiveCaseRoleUpdate(oldMember, newMember, parkedEvent);

    expect(newMember.roles.add).not.toHaveBeenCalled();
    expect(result.status).toBe('no_new_roles');
    expect(result.containmentRegressed).toBe(false);
  });

  it('restores the case role after a verification release lease expires', async () => {
    const { caseRole, oldMember, newMember } = removedCaseRole();
    const service = quarantineServiceWithModeOff();
    const parkedEvent = {
      ...parkedAccount(),
      quarantine_attempt_id: `${CASE_ROLE_RELEASE_ATTEMPT_PREFIX}attempt-1`,
      quarantine_lease_renewed_at: new Date(Date.now() - CASE_ROLE_RELEASE_LEASE_MS - 1),
    } as VerificationEvent;

    const result = await service.enforceActiveCaseRoleUpdate(oldMember, newMember, parkedEvent);

    expect(newMember.roles.add).toHaveBeenCalledWith(
      caseRole,
      `Restore compromised-account quarantine for case ${parkedEvent.id}`
    );
    expect(result.containmentRegressed).toBe(false);
  });

  it('returns a parked account to review when the removed case role cannot be restored', async () => {
    const { oldMember, newMember } = removedCaseRole();
    (newMember.roles.add as jest.Mock).mockRejectedValue(new Error('Missing permissions'));
    const verificationEventRepository = {
      patchMetadata: jest.fn().mockResolvedValue(createVerificationEvent()),
      markParkedContainmentIncomplete: jest.fn().mockResolvedValue(null),
    };
    const service = new RoleQuarantineService(
      createConfigService({ role_quarantine_mode: 'off' }),
      new InMemoryRoleQuarantineSnapshotRepository(),
      verificationEventRepository as any
    );
    const parkedEvent = parkedAccount();

    const result = await service.enforceActiveCaseRoleUpdate(oldMember, newMember, parkedEvent);

    expect(result.containmentRegressed).toBe(true);
    expect(verificationEventRepository.markParkedContainmentIncomplete).toHaveBeenCalledWith(
      parkedEvent.id,
      {}
    );
  });

  it('skips unsafe newly gained roles during active-case enforcement', async () => {
    const caseRole = createRole({ id: 'case-role' });
    const safeRole = createRole({ id: 'safe-role' });
    const managedRole = createRole({ id: 'managed-role', managed: true });
    const botRole = createRole({ id: 'bot-role', botId: 'bot-1' });
    const privilegedRole = createRole({
      id: 'privileged-role',
      permissions: [PermissionFlagsBits.ModerateMembers],
    });
    const exemptRole = createRole({ id: '100000000000000005' });
    const highRole = createRole({ id: 'high-role', position: 100 });
    const guildRoles = [
      caseRole,
      safeRole,
      managedRole,
      botRole,
      privilegedRole,
      exemptRole,
      highRole,
    ];
    const oldMember = createMember([caseRole], guildRoles);
    const newMember = createMember(guildRoles, guildRoles);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = new RoleQuarantineService(
      createConfigService({
        role_quarantine_mode: 'on',
        role_quarantine_exempt_role_ids: ['100000000000000005'],
      }),
      snapshots
    );

    const result = await service.enforceActiveCaseRoleUpdate(
      oldMember,
      newMember,
      createVerificationEvent()
    );

    expect(result.removedRoleIds).toEqual(['safe-role']);
    expect(result.skippedRoles.map((role) => role.role_id)).toEqual(
      expect.arrayContaining([
        'managed-role',
        'bot-role',
        'privileged-role',
        '100000000000000005',
        'high-role',
      ])
    );
    expect(newMember.roles.cache.has('safe-role')).toBe(false);
    expect(newMember.roles.cache.has('managed-role')).toBe(true);
    expect(newMember.roles.cache.has('100000000000000005')).toBe(true);
  });

  it('keeps a compromised account parked when a harmless managed role cannot be removed', async () => {
    const caseRole = createRole({ id: 'case-role' });
    const managedRole = createRole({ id: 'managed-role', managed: true });
    const oldMember = createMember([caseRole], [caseRole, managedRole]);
    const newMember = createMember([caseRole, managedRole], [caseRole, managedRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const verificationEventRepository = {
      patchMetadata: jest.fn().mockResolvedValue(createVerificationEvent()),
      markParkedContainmentIncomplete: jest.fn().mockResolvedValue({
        ...createVerificationEvent(),
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.INCOMPLETE,
      }),
    };
    const lockdown = {
      auditMemberBypasses: jest.fn().mockResolvedValue({
        memberId: 'user-1',
        bypasses: [],
        retainedPrivilegedRoleIds: [],
        retainedAdministratorRoleIds: [],
        unremovablePrivilegeReasons: [],
      }),
    };
    const service = new RoleQuarantineService(
      createConfigService({ role_quarantine_mode: 'on' }),
      snapshots,
      verificationEventRepository as any,
      lockdown as any
    );
    const parkedEvent = parkedAccount();

    const result = await service.enforceActiveCaseRoleUpdate(oldMember, newMember, parkedEvent);

    expect(result.skippedRoles).toEqual([expect.objectContaining({ role_id: 'managed-role' })]);
    expect(lockdown.auditMemberBypasses).toHaveBeenCalledWith(
      newMember,
      new Set(),
      null,
      'case-role'
    );
    expect(verificationEventRepository.markParkedContainmentIncomplete).not.toHaveBeenCalled();
  });

  it('unparks a compromised account when an unremovable role has a live bypass', async () => {
    const caseRole = createRole({ id: 'case-role' });
    const managedRole = managedAdminRole();
    const oldMember = createMember([caseRole], [caseRole, managedRole]);
    const newMember = createMember([caseRole, managedRole], [caseRole, managedRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const verificationEventRepository = {
      patchMetadata: jest.fn().mockResolvedValue(createVerificationEvent()),
      markParkedContainmentIncomplete: jest.fn().mockImplementation(async (_id, metadata) => ({
        ...createVerificationEvent(),
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.INCOMPLETE,
        metadata,
      })),
    };
    const lockdown = {
      auditMemberBypasses: jest.fn().mockResolvedValue({
        memberId: 'user-1',
        bypasses: [],
        retainedPrivilegedRoleIds: ['managed-role'],
        retainedAdministratorRoleIds: ['managed-role'],
        unremovablePrivilegeReasons: [],
      }),
    };
    const service = new RoleQuarantineService(
      createConfigService({ role_quarantine_mode: 'on' }),
      snapshots,
      verificationEventRepository as any,
      lockdown as any
    );
    const parkedEvent = parkedAccount();

    await service.enforceActiveCaseRoleUpdate(oldMember, newMember, parkedEvent);

    expect(verificationEventRepository.markParkedContainmentIncomplete).toHaveBeenCalledWith(
      parkedEvent.id,
      {}
    );
  });

  it('preserves newer evidence and reminder state while auditing an unremovable role', async () => {
    const caseRole = createRole({ id: 'case-role' });
    const managedRole = managedAdminRole();
    const oldMember = createMember([caseRole], [caseRole, managedRole]);
    const newMember = createMember([caseRole, managedRole], [caseRole, managedRole]);
    const repository = new InMemoryVerificationEventRepository();
    const event = await repository.createFromDetection(
      null,
      'guild-1',
      'user-1',
      VerificationStatus.PENDING
    );
    const parkedEvent = await repository.update(event.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      metadata: {
        evidence_bundle: { detection_history_count: 1 },
        support_thread_reminder: { reminderCount: 1 },
      },
    });
    if (!parkedEvent) throw new Error('Missing test case');
    const lockdown = {
      auditMemberBypasses: jest.fn().mockImplementation(async () => {
        await repository.patchMetadata(event.id, {
          evidence_bundle: { detection_history_count: 2 },
          support_thread_reminder: { reminderCount: 2 },
        });
        return {
          memberId: 'user-1',
          bypasses: [],
          retainedPrivilegedRoleIds: ['managed-role'],
          retainedAdministratorRoleIds: ['managed-role'],
          unremovablePrivilegeReasons: [],
        };
      }),
    };
    const service = new RoleQuarantineService(
      createConfigService({ role_quarantine_mode: 'on' }),
      new InMemoryRoleQuarantineSnapshotRepository(),
      repository,
      lockdown as unknown as ConstructorParameters<typeof RoleQuarantineService>[3]
    );
    const result = await service.enforceActiveCaseRoleUpdate(oldMember, newMember, parkedEvent);
    expect(result.containmentRegressed).toBe(true);
    expect(await repository.findById(event.id)).toMatchObject({
      status: VerificationStatus.PENDING,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
      metadata: {
        evidence_bundle: { detection_history_count: 2 },
        support_thread_reminder: { reminderCount: 2 },
        active_case_role_updates: expect.any(Array),
      },
    });
  });

  it('audits newly gained roles without removing them in audit-only mode', async () => {
    const caseRole = createRole({ id: 'case-role' });
    const gainedRole = createRole({ id: 'gained-role' });
    const oldMember = createMember([caseRole], [caseRole, gainedRole]);
    const newMember = createMember([caseRole, gainedRole], [caseRole, gainedRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = quarantineService(snapshots, 'audit_only');

    const result = await service.enforceActiveCaseRoleUpdate(
      oldMember,
      newMember,
      createVerificationEvent()
    );

    expect(result.status).toBe('audit_only');
    expect(result.plannedRoleIds).toEqual(['gained-role']);
    expect(result.removedRoleIds).toEqual([]);
    expect(newMember.roles.remove).not.toHaveBeenCalled();
    expect(newMember.roles.cache.has('gained-role')).toBe(true);
  });
});
