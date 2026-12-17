import { PermissionFlagsBits, Role, User } from 'discord.js';
import {
  RoleQuarantineApplyError,
  RoleQuarantineService,
} from '../../services/RoleQuarantineService';
import {
  InMemoryRoleQuarantineSnapshotRepository,
  InMemoryVerificationEventRepository,
} from '../fakes/inMemoryRepositories';
import {
  CaseKind,
  RoleQuarantineSnapshotPurpose,
  VerificationStatus,
} from '../../repositories/types';
import {
  createRole,
  createMember,
  createConfigService,
  createVerificationEvent,
  removedRoleSnapshot,
  quarantineService,
} from './roleQuarantineServiceTestHarness';

async function quarantineCurrentCase(
  service: RoleQuarantineService,
  member: ReturnType<typeof createMember>
) {
  const verificationEvent = {
    ...createVerificationEvent(),
    id: 'current-case',
    case_kind: CaseKind.COMPROMISED_ACCOUNT,
  };
  await service.quarantineCompromisedAccount(
    member,
    verificationEvent,
    { id: 'moderator-1' } as User,
    { attemptId: 'attempt-1', assertOwner: async () => undefined }
  );
}

describe('RoleQuarantineService (unit)', () => {
  it('removes all removable non-exempt roles and snapshots skipped roles', async () => {
    const safeRole = createRole({ id: 'safe-role', name: 'Community' });
    const managedRole = createRole({ id: 'managed-role', managed: true });
    const botRole = createRole({ id: 'bot-role', botId: 'bot-1' });
    const privilegedRole = createRole({
      id: 'privileged-role',
      permissions: [PermissionFlagsBits.ManageGuild],
    });
    const exemptRole = createRole({ id: '100000000000000005' });
    const highRole = createRole({ id: 'high-role', position: 100 });
    const caseRole = createRole({ id: 'case-role' });
    const member = createMember([
      safeRole,
      managedRole,
      botRole,
      privilegedRole,
      exemptRole,
      highRole,
      caseRole,
    ]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = new RoleQuarantineService(
      createConfigService({
        role_quarantine_mode: 'on',
        role_quarantine_exempt_role_ids: ['100000000000000005'],
      }),
      snapshots
    );

    const result = await service.quarantineMember(member, createVerificationEvent());

    expect(result.status).toBe('quarantined');
    expect(result.plannedRoleIds).toEqual(['safe-role']);
    expect(result.removedRoleIds).toEqual(['safe-role']);
    expect(result.originalRoleIds).not.toContain('case-role');
    expect(member.roles.remove).toHaveBeenCalledWith(
      safeRole,
      'Drasil role quarantine for case verification-1'
    );
    expect(member.roles.cache.has('safe-role')).toBe(false);
    expect(result.skippedRoles.map((role) => role.role_id)).toEqual(
      expect.arrayContaining([
        'managed-role',
        'bot-role',
        'privileged-role',
        '100000000000000005',
        'high-role',
      ])
    );
    const snapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
    expect(snapshot?.removed_role_ids).toEqual(['safe-role']);
  });

  it('does not quarantine the configured manual intake trigger role', async () => {
    const manualRole = createRole({ id: '100000000000000010', name: 'Manual Intake' });
    const communityRole = createRole({ id: 'community-role', name: 'Community' });
    const member = createMember([manualRole, communityRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = new RoleQuarantineService(
      createConfigService({
        role_quarantine_mode: 'on',
        manual_intake_enabled: true,
        manual_intake_role_id: manualRole.id,
      }),
      snapshots
    );

    const result = await service.quarantineMember(member, createVerificationEvent());

    expect(result.removedRoleIds).toEqual(['community-role']);
    expect(result.plannedRoleIds).toEqual(['community-role']);
    expect(result.skippedRoles).toEqual(
      expect.arrayContaining([expect.objectContaining({ role_id: manualRole.id })])
    );
    expect(member.roles.cache.has(manualRole.id)).toBe(true);
    expect(member.roles.cache.has(communityRole.id)).toBe(false);
  });

  it('preserves the standard quarantine privilege policy for moderation permissions', async () => {
    const removableRoles = [
      createRole({ id: 'channel-role', permissions: [PermissionFlagsBits.ManageChannels] }),
      createRole({ id: 'kick-role', permissions: [PermissionFlagsBits.KickMembers] }),
      createRole({ id: 'ban-role', permissions: [PermissionFlagsBits.BanMembers] }),
      createRole({ id: 'message-role', permissions: [PermissionFlagsBits.ManageMessages] }),
      createRole({ id: 'thread-role', permissions: [PermissionFlagsBits.ManageThreads] }),
      createRole({ id: 'webhook-role', permissions: [PermissionFlagsBits.ManageWebhooks] }),
      createRole({ id: 'invite-role', permissions: [PermissionFlagsBits.CreateInstantInvite] }),
      createRole({ id: 'mute-role', permissions: [PermissionFlagsBits.MuteMembers] }),
      createRole({ id: 'deafen-role', permissions: [PermissionFlagsBits.DeafenMembers] }),
      createRole({ id: 'move-role', permissions: [PermissionFlagsBits.MoveMembers] }),
      createRole({ id: 'nickname-role', permissions: [PermissionFlagsBits.ManageNicknames] }),
      createRole({
        id: 'expression-role',
        permissions: [PermissionFlagsBits.ManageGuildExpressions],
      }),
      createRole({
        id: 'create-expression-role',
        permissions: [PermissionFlagsBits.CreateGuildExpressions],
      }),
      createRole({ id: 'event-role', permissions: [PermissionFlagsBits.ManageEvents] }),
      createRole({ id: 'create-event-role', permissions: [PermissionFlagsBits.CreateEvents] }),
      createRole({ id: 'mention-role', permissions: [PermissionFlagsBits.MentionEveryone] }),
    ];
    const member = createMember(removableRoles);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = quarantineService(snapshots, 'on');

    const result = await service.quarantineMember(member, createVerificationEvent());

    expect(result.removedRoleIds).toEqual([
      'channel-role',
      'kick-role',
      'ban-role',
      'message-role',
      'thread-role',
      'webhook-role',
      'invite-role',
      'mute-role',
      'deafen-role',
      'move-role',
      'nickname-role',
      'expression-role',
      'create-expression-role',
      'event-role',
      'create-event-role',
      'mention-role',
    ]);
    expect(result.skippedRoles).toEqual([]);
  });

  it('removes privileged and normally exempt roles for a compromised account', async () => {
    const privilegedRoles = [
      createRole({ id: 'mute-role', permissions: [PermissionFlagsBits.MuteMembers] }),
      createRole({ id: 'deafen-role', permissions: [PermissionFlagsBits.DeafenMembers] }),
      createRole({ id: 'move-role', permissions: [PermissionFlagsBits.MoveMembers] }),
      createRole({ id: 'nickname-role', permissions: [PermissionFlagsBits.ManageNicknames] }),
      createRole({
        id: 'expression-role',
        permissions: [PermissionFlagsBits.ManageGuildExpressions],
      }),
      createRole({
        id: 'create-expression-role',
        permissions: [PermissionFlagsBits.CreateGuildExpressions],
      }),
      createRole({ id: 'event-role', permissions: [PermissionFlagsBits.ManageEvents] }),
      createRole({ id: 'create-event-role', permissions: [PermissionFlagsBits.CreateEvents] }),
      createRole({ id: 'mention-role', permissions: [PermissionFlagsBits.MentionEveryone] }),
      createRole({ id: 'invite-role', permissions: [PermissionFlagsBits.CreateInstantInvite] }),
    ];
    const exemptRole = createRole({ id: '100000000000000005' });
    const manualRole = createRole({ id: '100000000000000010' });
    const member = createMember([...privilegedRoles, exemptRole, manualRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = new RoleQuarantineService(
      createConfigService({
        role_quarantine_mode: 'off',
        role_quarantine_exempt_role_ids: [exemptRole.id],
        manual_intake_enabled: true,
        manual_intake_role_id: manualRole.id,
      }),
      snapshots
    );
    const verificationEvent = {
      ...createVerificationEvent(),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
    };

    const result = await service.quarantineCompromisedAccount(
      member,
      verificationEvent,
      { id: 'moderator-1' } as User,
      { attemptId: 'attempt-1', assertOwner: async () => undefined }
    );

    expect(result.purpose).toBe(RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT);
    expect(result.removedRoleIds).toEqual([
      'mute-role',
      'deafen-role',
      'move-role',
      'nickname-role',
      'expression-role',
      'create-expression-role',
      'event-role',
      'create-event-role',
      'mention-role',
      'invite-role',
      '100000000000000005',
      '100000000000000010',
    ]);
    expect(result.failedRemovals).toEqual([]);
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toEqual(
      expect.objectContaining({
        metadata: expect.objectContaining({
          privileged_role_ids_at_snapshot: [
            'mute-role',
            'deafen-role',
            'move-role',
            'nickname-role',
            'expression-role',
            'create-expression-role',
            'event-role',
            'create-event-role',
            'mention-role',
            'invite-role',
          ],
        }),
      })
    );
  });

  it('records planned restore role ids before Discord removals are finalized', async () => {
    const safeRole = createRole({ id: 'safe-role' });
    const member = createMember([safeRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = quarantineService(snapshots, 'on');
    const updateSnapshot = jest
      .spyOn(snapshots, 'update')
      .mockRejectedValueOnce(new Error('Database unavailable'));

    try {
      const failure = await service
        .quarantineMember(member, createVerificationEvent())
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RoleQuarantineApplyError);
      expect(failure).toEqual(
        expect.objectContaining({
          message: expect.stringContaining('Database unavailable'),
          result: expect.objectContaining({
            removedRoleIds: ['safe-role'],
            snapshotId: expect.any(String),
          }),
        })
      );
      const snapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
      expect(snapshot?.removed_role_ids).toEqual(['safe-role']);
      expect(member.roles.cache.has('safe-role')).toBe(false);
    } finally {
      updateSnapshot.mockRestore();
    }
  });

  it('does not let a superseded compromised-account attempt overwrite the active snapshot', async () => {
    const safeRole = createRole({ id: 'safe-role' });
    const member = createMember([safeRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = quarantineService(snapshots, 'off');
    const assertAttemptOwner = jest.fn(async () => undefined);
    jest.spyOn(snapshots, 'updateForQuarantineAttempt').mockImplementationOnce(async (id) => {
      const active = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
      if (!active) {
        throw new Error('Expected active snapshot');
      }
      await snapshots.update(active.id, { removedRoleIds: ['new-owner-role'] });
      expect(id).toBe(active.id);
      return null;
    });

    const failure = await service
      .quarantineCompromisedAccount(
        member,
        { ...createVerificationEvent(), case_kind: CaseKind.COMPROMISED_ACCOUNT },
        { id: 'moderator-1' } as User,
        { attemptId: 'attempt-1', assertOwner: assertAttemptOwner }
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RoleQuarantineApplyError);
    expect(assertAttemptOwner).toHaveBeenCalledTimes(3);
    const snapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
    expect(snapshot?.removed_role_ids).toEqual(['new-owner-role']);
  });

  it('records only successfully removed role ids after failed removals are known', async () => {
    const safeRole = createRole({ id: 'safe-role' });
    const failedRole = createRole({ id: 'failed-role' });
    const member = createMember([safeRole, failedRole]);
    (member.roles.remove as jest.Mock).mockImplementation(async (role: Role) => {
      if (role.id === failedRole.id) {
        throw new Error('Missing permissions');
      }
      member.roles.cache.delete(role.id);
    });
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = quarantineService(snapshots, 'on');

    const result = await service.quarantineMember(member, createVerificationEvent());

    expect(result.plannedRoleIds).toEqual(['safe-role', 'failed-role']);
    expect(result.removedRoleIds).toEqual(['safe-role']);
    expect(result.failedRemovals).toEqual([
      expect.objectContaining({ role_id: 'failed-role', reason: 'Missing permissions' }),
    ]);
    const snapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
    expect(snapshot?.removed_role_ids).toEqual(['safe-role']);
  });

  it('clears a transient removal failure after a compromised-account retry succeeds', async () => {
    const role = createRole({ id: 'retry-role' });
    const member = createMember([role]);
    (member.roles.remove as jest.Mock).mockRejectedValueOnce(new Error('Discord unavailable'));
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = quarantineService(snapshots, 'off');
    const verificationEvent = {
      ...createVerificationEvent(),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
    };

    const first = await service.quarantineCompromisedAccount(
      member,
      verificationEvent,
      { id: 'moderator-1' } as User,
      { attemptId: 'attempt-1', assertOwner: async () => undefined }
    );
    const second = await service.quarantineCompromisedAccount(
      member,
      verificationEvent,
      { id: 'moderator-1' } as User,
      { attemptId: 'attempt-2', assertOwner: async () => undefined }
    );

    expect(first.failedRemovals).toEqual([
      expect.objectContaining({ role_id: role.id, reason: 'Discord unavailable' }),
    ]);
    expect(second.failedRemovals).toEqual([]);
    expect(second.removedRoleIds).toEqual([role.id]);
    const snapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
    expect(snapshot?.failed_removals).toEqual([]);
  });

  it('relinks an upgraded active snapshot to the current compromised-account case', async () => {
    const role = createRole({ id: 'current-role' });
    const member = createMember([role]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    await snapshots.create(removedRoleSnapshot('older-case', 'older-role'));
    const service = quarantineService(snapshots, 'off');
    await quarantineCurrentCase(service, member);

    const snapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
    expect(snapshot?.verification_event_id).toBe('current-case');
    expect(snapshot?.original_role_ids).toEqual(['older-role', 'current-role']);
  });

  it('starts a fresh snapshot when the member rejoined after the active snapshot was created', async () => {
    const currentRole = createRole({ id: 'current-role' });
    const member = createMember([currentRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const staleSnapshot = await snapshots.create({
      serverId: 'guild-1',
      userId: 'user-1',
      verificationEventId: 'older-case',
      mode: 'on',
      purpose: RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
      originalRoleIds: ['older-role'],
      plannedRoleIds: ['older-role'],
      removedRoleIds: ['older-role'],
    });
    Object.assign(member, {
      joinedAt: new Date(staleSnapshot.created_at!.getTime() + 1_000),
    });
    const service = quarantineService(snapshots, 'off');
    await quarantineCurrentCase(service, member);

    const activeSnapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
    expect(activeSnapshot?.id).not.toBe(staleSnapshot.id);
    expect(activeSnapshot?.verification_event_id).toBe('current-case');
    expect(activeSnapshot?.original_role_ids).toEqual(['current-role']);
    expect(activeSnapshot?.removed_role_ids).toEqual(['current-role']);
  });

  it('does not add late-granted roles to the restoration set', async () => {
    const originalRole = createRole({ id: 'original-role' });
    const latePrivilegedRole = createRole({
      id: 'late-privileged-role',
      permissions: [PermissionFlagsBits.ManageEvents],
    });
    const member = createMember([latePrivilegedRole], [originalRole, latePrivilegedRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    await snapshots.create({
      serverId: 'guild-1',
      userId: 'user-1',
      verificationEventId: 'verification-1',
      mode: 'on',
      purpose: RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
      originalRoleIds: [originalRole.id],
      plannedRoleIds: [originalRole.id],
      removedRoleIds: [originalRole.id],
      metadata: { privileged_role_ids_at_snapshot: [] },
    });
    const service = quarantineService(snapshots, 'off');
    const verificationEvent = {
      ...createVerificationEvent(),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
    };

    await service.quarantineCompromisedAccount(
      member,
      verificationEvent,
      { id: 'moderator-1' } as User,
      { attemptId: 'attempt-1', assertOwner: async () => undefined }
    );
    const snapshot = await snapshots.findActiveByServerAndUser('guild-1', 'user-1');
    const restore = await service.restoreMemberRoles(member, { id: 'moderator-1' } as User);

    expect(snapshot?.original_role_ids).toEqual([originalRole.id]);
    expect(snapshot?.removed_role_ids).toEqual([originalRole.id, latePrivilegedRole.id]);
    expect(snapshot?.metadata).toEqual(
      expect.objectContaining({ privileged_role_ids_at_snapshot: [] })
    );
    expect(restore.attemptedRoleIds).toEqual([originalRole.id]);
    expect(member.roles.cache.has(originalRole.id)).toBe(true);
    expect(member.roles.cache.has(latePrivilegedRole.id)).toBe(false);
  });

  it('preserves legacy audit-only mode without removing roles', async () => {
    const safeRole = createRole({ id: 'safe-role' });
    const member = createMember([safeRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    const service = quarantineService(snapshots, 'audit_only');

    const result = await service.quarantineMember(member, createVerificationEvent());

    expect(result.status).toBe('audit_only');
    expect(result.plannedRoleIds).toEqual(['safe-role']);
    expect(result.removedRoleIds).toEqual([]);
    expect(member.roles.remove).not.toHaveBeenCalled();
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toBeNull();
  });

  it('does not remove roles again when an active snapshot already exists', async () => {
    const safeRole = createRole({ id: 'safe-role' });
    const member = createMember([], [safeRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    await snapshots.create(removedRoleSnapshot('verification-1', 'safe-role'));
    const service = quarantineService(snapshots, 'on');

    const result = await service.quarantineMember(member, createVerificationEvent());

    expect(result.status).toBe('already_active');
    expect(member.roles.remove).not.toHaveBeenCalled();
  });

  it('removes a snapshotted role that reappears while the standard case remains active', async () => {
    const restoredRole = createRole({ id: 'restored-role' });
    const member = createMember([restoredRole]);
    const snapshots = new InMemoryRoleQuarantineSnapshotRepository();
    await snapshots.create(removedRoleSnapshot('verification-old', 'restored-role'));
    const service = quarantineService(snapshots, 'on');

    const result = await service.quarantineMember(member, createVerificationEvent());

    expect(result.status).toBe('quarantined');
    expect(member.roles.remove).toHaveBeenCalledWith(
      restoredRole,
      'Drasil role quarantine for case verification-1'
    );
    expect(member.roles.cache.has('restored-role')).toBe(false);
    await expect(snapshots.findActiveByServerAndUser('guild-1', 'user-1')).resolves.toEqual(
      expect.objectContaining({ verification_event_id: 'verification-1' })
    );
  });

  it('preserves an intervening review assignment when recording a role update', async () => {
    const repository = new InMemoryVerificationEventRepository();
    const created = await repository.createFromDetection(
      null,
      'guild-1',
      'user-1',
      VerificationStatus.PENDING
    );
    const snapshot = await repository.findById(created.id);
    const deadline = new Date(Date.now() + 86400000);
    expect(await repository.scheduleCaseReview(snapshot!, 'mod', deadline)).not.toBeNull();
    const service = new RoleQuarantineService(
      createConfigService({ role_quarantine_mode: 'audit_only' }),
      new InMemoryRoleQuarantineSnapshotRepository(),
      repository
    );
    await service.enforceActiveCaseRoleUpdate(
      createMember([]),
      createMember([createRole({ id: 'gained' })]),
      snapshot!
    );
    expect(await repository.findById(created.id)).toMatchObject({
      review_after: deadline,
      updated_at: snapshot!.updated_at,
      metadata: { review_owner_id: 'mod', active_case_role_updates: expect.any(Array) },
    });
  });
});
