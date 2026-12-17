import { PermissionFlagsBits, User } from 'discord.js';
import { RoleQuarantineService } from '../../services/RoleQuarantineService';
import { InMemoryRoleQuarantineSnapshotRepository } from '../fakes/inMemoryRepositories';
import {
  RoleQuarantineSnapshotPurpose,
  RoleQuarantineSnapshotStatus,
} from '../../repositories/types';
import {
  createRole,
  createMember,
  createConfigService,
  createVerificationEvent,
  removedRoleSnapshot,
  quarantineService,
} from './roleQuarantineServiceTestHarness';

async function removedCommunityRole() {
  const communityRole = createRole({ id: 'community-role', name: 'Community' });
  const member = createMember([], [communityRole]);
  const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
  const snapshot = await snapshots.create({
    serverId: 'guild-1',
    userId: 'user-1',
    verificationEventId: 'verification-1',
    mode: 'on',
    purpose: RoleQuarantineSnapshotPurpose.STANDARD_CASE,
    originalRoleIds: [communityRole.id],
    plannedRoleIds: [communityRole.id],
    removedRoleIds: [communityRole.id],
  });
  return { communityRole, member, snapshots, snapshot };
}

describe('RoleQuarantineService (unit)', () => {
  it('restores a privileged role that was privileged when account quarantine began', async () => {
    const privilegedRole = createRole({
      id: 'privileged-role',
      permissions: [PermissionFlagsBits.Administrator],
    });
    const member = createMember([], [privilegedRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    await snapshots.create({
      serverId: 'guild-1',
      userId: 'user-1',
      verificationEventId: 'verification-1',
      mode: 'on',
      purpose: RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
      originalRoleIds: [privilegedRole.id],
      plannedRoleIds: [privilegedRole.id],
      removedRoleIds: [privilegedRole.id],
      metadata: { privileged_role_ids_at_snapshot: [privilegedRole.id] },
    });
    const service = quarantineService(snapshots, 'off');

    const result = await service.restoreMemberRoles(member, { id: 'moderator-1' } as User);

    expect(result.status).toBe('restored');
    expect(result.restoredRoleIds).toEqual([privilegedRole.id]);
    expect(member.roles.cache.has(privilegedRole.id)).toBe(true);
  });

  it('holds role restoration when a pending case appears immediately before the add', async () => {
    const { member, snapshots, snapshot } = await removedCommunityRole();
    const service = quarantineService(snapshots, 'on');
    const fence = { canRestoreRole: jest.fn().mockResolvedValue(false) };

    const result = await service.restoreMemberRoles(member, undefined, fence);

    expect(result.status).toBe('held_pending_case');
    expect(fence.canRestoreRole).toHaveBeenCalledTimes(1);
    expect(member.roles.add).not.toHaveBeenCalled();
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toEqual(
      expect.objectContaining({ id: snapshot.id, status: RoleQuarantineSnapshotStatus.ACTIVE })
    );
  });

  it('removes a restored role when a pending case appears during the add', async () => {
    const { communityRole, member, snapshots, snapshot } = await removedCommunityRole();
    const service = quarantineService(snapshots, 'on');
    const fence = {
      canRestoreRole: jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
    };

    const result = await service.restoreMemberRoles(member, undefined, fence);

    expect(result.status).toBe('held_pending_case');
    expect(result.restoredRoleIds).toEqual([]);
    expect(fence.canRestoreRole).toHaveBeenCalledTimes(2);
    expect(member.roles.add).toHaveBeenCalledWith(communityRole, expect.any(String));
    expect(member.roles.remove).toHaveBeenCalledWith(
      communityRole,
      'Drasil role quarantine restore halted by pending case'
    );
    expect(member.roles.cache.has(communityRole.id)).toBe(false);
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toEqual(
      expect.objectContaining({ id: snapshot.id, status: RoleQuarantineSnapshotStatus.ACTIVE })
    );
  });

  it('does not restore a manual intake trigger role from an older active quarantine snapshot', async () => {
    const manualRole = createRole({ id: '100000000000000010', name: 'Manual Intake' });
    const communityRole = createRole({ id: 'community-role', name: 'Community' });
    const member = createMember([], [manualRole, communityRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    await snapshots.create({
      serverId: 'guild-1',
      userId: 'user-1',
      verificationEventId: 'verification-1',
      mode: 'on',
      originalRoleIds: [manualRole.id, communityRole.id],
      plannedRoleIds: [manualRole.id, communityRole.id],
      removedRoleIds: [manualRole.id, communityRole.id],
    });
    const service = new RoleQuarantineService(
      createConfigService({
        role_quarantine_mode: 'on',
        manual_intake_enabled: true,
        manual_intake_role_id: manualRole.id,
      }),
      snapshots
    );

    const result = await service.restoreMemberRoles(member);

    expect(result.restoredRoleIds).toEqual(['community-role']);
    expect(result.skippedRoles).toEqual(
      expect.arrayContaining([expect.objectContaining({ role_id: manualRole.id })])
    );
    expect(member.roles.cache.has(manualRole.id)).toBe(false);
    expect(member.roles.cache.has(communityRole.id)).toBe(true);
  });

  it('restores removed roles additively and skips roles that are no longer safe', async () => {
    const restoredRole = createRole({ id: 'restored-role' });
    const newRole = createRole({ id: 'new-role' });
    const privilegedRole = createRole({
      id: 'privileged-role',
      permissions: [PermissionFlagsBits.Administrator],
    });
    const member = createMember([newRole], [restoredRole, newRole, privilegedRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const snapshot = await snapshots.create({
      serverId: 'guild-1',
      userId: 'user-1',
      verificationEventId: 'verification-1',
      mode: 'on',
      originalRoleIds: ['restored-role', 'privileged-role'],
      plannedRoleIds: ['restored-role', 'privileged-role'],
      removedRoleIds: ['restored-role', 'missing-role', 'privileged-role'],
    });
    const service = quarantineService(snapshots, 'on');

    const result = await service.restoreMemberRoles(member, { id: 'moderator-1' } as User);

    expect(result.status).toBe('restored');
    expect(result.restoredRoleIds).toEqual(['restored-role']);
    expect(result.skippedRoles.map((role) => role.role_id)).toEqual(['privileged-role']);
    expect(member.roles.cache.has('new-role')).toBe(true);
    expect(member.roles.cache.has('restored-role')).toBe(true);
    expect(member.roles.add).toHaveBeenCalledWith(
      restoredRole,
      'Drasil role quarantine restore by moderator-1'
    );
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toBeNull();
    const updated = await snapshots.update(snapshot.id, {});
    expect(updated?.status).toBe(RoleQuarantineSnapshotStatus.RESTORED);
  });

  it('abandons an earlier membership snapshot instead of restoring its roles', async () => {
    const previousMembershipRole = createRole({ id: 'previous-membership-role' });
    const member = createMember([], [previousMembershipRole]);
    Object.assign(member, { joinedAt: new Date(Date.now() + 60_000) });
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const snapshot = await snapshots.create({
      serverId: 'guild-1',
      userId: 'user-1',
      verificationEventId: 'verification-1',
      mode: 'on',
      originalRoleIds: [previousMembershipRole.id],
      plannedRoleIds: [previousMembershipRole.id],
      removedRoleIds: [previousMembershipRole.id],
    });
    const service = quarantineService(snapshots, 'on');

    const result = await service.restoreMemberRoles(member, { id: 'moderator-1' } as User);

    expect(result.status).toBe('abandoned_membership_changed');
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(await snapshots.update(snapshot.id, {})).toEqual(
      expect.objectContaining({
        status: RoleQuarantineSnapshotStatus.ABANDONED,
        metadata: expect.objectContaining({
          abandon_reason: 'membership_replaced_before_role_restoration',
          abandoned_by: 'moderator-1',
        }),
      })
    );
  });

  it('does not restore roles removed after restriction started', async () => {
    const originalRole = createRole({ id: 'original-role' });
    const caseRole = createRole({ id: 'case-role' });
    const gainedRole = createRole({ id: 'gained-role' });
    const oldMember = createMember([caseRole], [caseRole, originalRole, gainedRole]);
    const activeMember = createMember([caseRole, gainedRole], [caseRole, originalRole, gainedRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    await snapshots.create(removedRoleSnapshot('verification-1', 'original-role'));
    const service = quarantineService(snapshots, 'on');

    await service.enforceActiveCaseRoleUpdate(oldMember, activeMember, createVerificationEvent());
    const restoreResult = await service.restoreMemberRoles(activeMember, {
      id: 'moderator-1',
    } as User);

    expect(restoreResult.restoredRoleIds).toEqual(['original-role']);
    expect(activeMember.roles.cache.has('original-role')).toBe(true);
    expect(activeMember.roles.cache.has('gained-role')).toBe(false);
    expect(activeMember.roles.add).toHaveBeenCalledWith(
      originalRole,
      'Drasil role quarantine restore by moderator-1'
    );
  });

  it('keeps a snapshot active when a role restore fails so it can be retried', async () => {
    const restoredRole = createRole({ id: 'restored-role' });
    const member = createMember([], [restoredRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const snapshot = await snapshots.create(removedRoleSnapshot('verification-1', 'restored-role'));
    const service = quarantineService(snapshots, 'on');
    (member.roles.add as jest.Mock).mockRejectedValueOnce(new Error('Discord unavailable'));

    const firstResult = await service.restoreMemberRoles(member, { id: 'moderator-1' } as User);

    expect(firstResult.status).toBe('partially_restored');
    expect(firstResult.failedRestores).toEqual([
      expect.objectContaining({ role_id: 'restored-role', reason: 'Discord unavailable' }),
    ]);
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toEqual(
      expect.objectContaining({ id: snapshot.id })
    );

    const secondResult = await service.restoreMemberRoles(member, { id: 'moderator-1' } as User);

    expect(secondResult.status).toBe('restored');
    expect(secondResult.restoredRoleIds).toEqual(['restored-role']);
    expect(member.roles.cache.has('restored-role')).toBe(true);
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toBeNull();
  });

  it('keeps a snapshot active when restore skips a retryable role hierarchy issue', async () => {
    const highRole = createRole({ id: 'high-role', position: 100 });
    const member = createMember([], [highRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const snapshot = await snapshots.create(removedRoleSnapshot('verification-1', 'high-role'));
    const service = quarantineService(snapshots, 'on');

    const result = await service.restoreMemberRoles(member, { id: 'moderator-1' } as User);

    expect(result.status).toBe('partially_restored');
    expect(result.skippedRoles).toEqual([
      expect.objectContaining({ role_id: 'high-role', reason: 'role is at or above Drasil role' }),
    ]);
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toEqual(
      expect.objectContaining({ id: snapshot.id })
    );
  });

  it('does not restore a configured honeypot role during role gate cleanup', async () => {
    const honeypotRole = createRole({ id: '111111111111111111', name: 'Robot' });
    const member = createMember([], [honeypotRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const snapshot = await snapshots.create({
      serverId: 'guild-1',
      userId: 'user-1',
      verificationEventId: 'verification-1',
      mode: 'automatic',
      originalRoleIds: [honeypotRole.id],
      plannedRoleIds: [honeypotRole.id],
      removedRoleIds: [honeypotRole.id],
    });
    const service = new RoleQuarantineService(
      createConfigService({
        role_quarantine_mode: 'on',
        role_gate_enabled: true,
        honeypot_role_id: honeypotRole.id,
      }),
      snapshots
    );

    const result = await service.restoreMemberRoles(member, { id: 'moderator-1' } as User);

    expect(result.status).toBe('restored');
    expect(result.restoredRoleIds).toEqual([]);
    expect(result.skippedRoles).toEqual([
      expect.objectContaining({
        role_id: honeypotRole.id,
        reason: 'policy-managed role gate role',
      }),
    ]);
    expect(member.roles.add).not.toHaveBeenCalled();
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toBeNull();
    const updated = await snapshots.update(snapshot.id, {});
    expect(updated?.status).toBe(RoleQuarantineSnapshotStatus.RESTORED);
  });

  it('abandons an active snapshot without restoring roles', async () => {
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const snapshot = await snapshots.create(removedRoleSnapshot('verification-1', 'role-1'));
    const service = quarantineService(snapshots, 'on');

    const result = await service.abandonActiveSnapshot('guild-1', 'user-1', 'ban', 'moderator-1');

    expect(result).toEqual({ status: 'abandoned', snapshotId: snapshot.id });
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toBeNull();
    const updated = await snapshots.update(snapshot.id, {});
    expect(updated?.status).toBe(RoleQuarantineSnapshotStatus.ABANDONED);
    expect(updated?.metadata).toEqual(
      expect.objectContaining({ abandon_reason: 'ban', abandoned_by: 'moderator-1' })
    );
  });
});
