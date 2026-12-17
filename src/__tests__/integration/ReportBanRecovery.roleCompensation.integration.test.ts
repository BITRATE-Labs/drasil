import { createRestrictionRole } from '../fixtures/restrictionRepair';
import { RoleQuarantineSnapshotRepository } from '../../repositories/RoleQuarantineSnapshotRepository';
import {
  RoleQuarantineService,
  IRoleQuarantineService,
} from '../../services/RoleQuarantineService';
import { NotificationManager } from '../../services/NotificationManager';
import { EmbedBuilder, Role } from 'discord.js';
import { VerificationStatus } from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import { fixture, createPausePoint, integration } from './reportBanRecoveryTestHarness';

jest.mock('../../../apps/web/lib/setupDataAdapter', () => ({ getPostgresPool: jest.fn() }));

async function changeRestrictionDuringAssignment(
  f: Awaited<ReturnType<typeof fixture>>,
  eventId: string,
  mode: string
): Promise<void> {
  if (mode === 'configured-role-changed') f.roles.getCaseRoleId.mockResolvedValue('new-role');
  if (mode === 'other-pending-case')
    await f.cases.createFromDetection(null, 'guild', 'target', VerificationStatus.PENDING);
  if (mode === 'active-ban')
    await getPrismaClient().moderation_action_requests.update({
      where: { id: f.request.id },
      data: { metadata: { report_ban_phase: 'enforcement_started' } },
    });
  if (mode === 'terminal-ban') {
    await f.cases.update(eventId, { status: VerificationStatus.BANNED });
    await f.members.upsertMember('guild', 'target', {
      verification_status: VerificationStatus.BANNED,
    });
  }
  if (mode === 'later-join')
    await f.members.upsertMember('guild', 'target', { join_date: new Date() });
  if (mode === 'discord-later-join')
    (f.guild.members.fetch as jest.Mock).mockResolvedValue({
      ...f.member,
      joinedAt: new Date(),
    });
  if (mode === 'newer-restriction')
    await f.members.upsertMember('guild', 'target', {
      verification_status: VerificationStatus.PENDING,
      case_role_active: true,
      last_status_change: new Date(),
    });
}

function seedPendingMember(f: Awaited<ReturnType<typeof fixture>>) {
  return f.members.upsertMember('guild', 'target', {
    join_date: f.member.joinedAt!,
    verification_status: VerificationStatus.PENDING,
    case_role_active: false,
  });
}

async function expectVerifiedWithoutCaseRole(
  f: Awaited<ReturnType<typeof fixture>>,
  eventId: string
) {
  expect((await f.cases.findById(eventId))?.status).toBe('verified');
  expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
    verification_status: 'verified',
    case_role_active: false,
  });
}

integration('report-ban stale worker recovery with real services and Postgres', () => {
  it.each([
    'released',
    'restore-failure',
    'other-pending',
    'active-ban',
    'later-join',
    'new-owner-during-restore',
    'later-join-during-restore',
  ])(
    'compensates actual quarantine removal after verification already restored the snapshot: %s',
    async (state) => {
      const snapshots = new RoleQuarantineSnapshotRepository(getPrismaClient());
      const quarantine = new RoleQuarantineService(
        {
          getServerConfig: jest.fn().mockResolvedValue({
            guild_id: 'guild',
            case_role_id: 'case-role',
            settings: { role_quarantine_mode: 'on' },
          }),
        } as never,
        snapshots
      );
      const f = await fixture(true, quarantine);
      const role = createRestrictionRole('community-role');
      const cache = new Map([[role.id, role]]);
      const caseRole = { id: 'case-role' } as Role;
      f.roles.assignCaseRole.mockImplementation(async () => {
        cache.set(caseRole.id, caseRole);
        return true;
      });
      f.roles.removeCaseRole.mockImplementation(async () => {
        cache.delete(caseRole.id);
        return true;
      });
      const bot = { roles: { highest: { position: 100, comparePositionTo: () => 100 } } };
      Object.assign(f.guild, {
        roles: { cache, fetch: jest.fn(async (id) => (id === role.id ? role : null)) },
      });
      Object.assign(f.guild.members, { me: bot, fetchMe: jest.fn().mockResolvedValue(bot) });

      const roleChange = createPausePoint();
      Object.assign(f.member, {
        roles: {
          cache,
          remove: jest.fn(async (removed: Role) => {
            roleChange.arrive();
            await roleChange.gate;
            cache.delete(removed.id);
          }),
          add: jest.fn(async (added: Role) => {
            if (state === 'restore-failure') throw new Error('role add denied');
            cache.set(added.id, added);
            if (state === 'new-owner-during-restore')
              await f.cases.createFromDetection(
                null,
                'guild',
                'target',
                VerificationStatus.PENDING
              );
            if (state === 'later-join-during-restore')
              (f.guild.members.fetch as jest.Mock).mockResolvedValue({
                ...f.member,
                joinedAt: new Date(),
              });
          }),
        },
      });
      await seedPendingMember(f);
      const event = await f.createPendingCase();
      const applying = f.moderation
        .applyCaseRole(f.member, f.moderator)
        .catch((error: unknown) => error);
      await Promise.race([
        roleChange.reached,
        applying.then(() => {
          throw new Error('Role removal did not start');
        }),
      ]);
      try {
        await f.moderation.verifyUser(f.member, f.moderator);
        expect(await snapshots.findActiveByServerAndUser('guild', 'target')).toBeNull();
        if (state === 'other-pending')
          await f.cases.createFromDetection(null, 'guild', 'target', VerificationStatus.PENDING);
        if (state === 'active-ban')
          await getPrismaClient().moderation_action_requests.update({
            where: { id: f.request.id },
            data: { metadata: { report_ban_phase: 'enforcement_started' } },
          });
        if (state === 'later-join')
          await f.members.upsertMember('guild', 'target', { join_date: new Date() });
      } finally {
        roleChange.resume();
      }
      const result = await applying;
      if (state === 'restore-failure') expect(result).toBeInstanceOf(Error);
      else expect(result).toBe(true);
      expect(cache.has(role.id)).toBe(['released', 'later-join-during-restore'].includes(state));
      expect(cache.has(caseRole.id)).toBe(
        ['other-pending', 'active-ban', 'later-join', 'new-owner-during-restore'].includes(state)
      );
      const snapshotRows = await getPrismaClient().role_quarantine_snapshots.findMany({
        where: { verification_event_id: event.id },
      });
      expect(snapshotRows).toHaveLength(1);
      expect(snapshotRows[0].status).toBe('restored');
      await expectVerifiedWithoutCaseRole(f, event.id);
    }
  );

  it.each([
    'fetch-deleted',
    'edit-deleted',
    'button-deleted',
    'fetch-transient',
    'edit-transient',
    'button-transient',
    'fetch-ambiguous',
    'edit-ambiguous',
    'button-ambiguous',
  ])('closes a linked case through actual notification handling: %s', async (mode) => {
    const f = await fixture();
    const event = await f.createPendingCase();
    await f.cases.update(event.id, {
      notification_message_id: 'notice',
      notification_channel_id: 'admin',
    });
    const manager = new NotificationManager(
      f.client,
      { getServerConfig: jest.fn().mockResolvedValue({ settings: {} }) } as never,
      f.detections
    );
    const edit = jest.fn().mockResolvedValue(undefined);
    const message = { embeds: [new EmbedBuilder().setTitle('Case')], edit };
    const fetch = jest.fn().mockResolvedValue(message);
    const failure = mode.endsWith('deleted')
      ? { code: 10008 }
      : mode.endsWith('ambiguous')
        ? new Error('connection timed out')
        : { code: 50013 };
    if (mode.startsWith('fetch')) fetch.mockRejectedValue(failure);
    else if (mode.startsWith('button'))
      edit.mockResolvedValueOnce(undefined).mockRejectedValue(failure);
    else edit.mockRejectedValue(failure);
    const routed = manager as unknown as {
      getExistingNotificationChannel: () => Promise<unknown>;
    };
    jest.spyOn(routed, 'getExistingNotificationChannel').mockResolvedValue({ messages: { fetch } });
    f.notifications.logActionToMessage.mockImplementation(manager.logActionToMessage.bind(manager));
    f.notifications.updateNotificationButtons.mockImplementation(
      manager.updateNotificationButtons.bind(manager)
    );
    const result = await f.execute();
    if (!mode.endsWith('deleted')) {
      expect(result).toMatchObject({ status: 'banned_updates_pending' });
      expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(0);
      fetch.mockResolvedValue(message);
      edit.mockResolvedValue(undefined);
      const stored = (await f.requests.findById(f.request.id))!;
      expect(await f.security.reconcileReportBan(stored)).toEqual({ status: 'banned' });
    } else expect(result).toEqual({ status: 'banned' });
    expect((await f.cases.findById(event.id))?.status).toBe('banned');
    expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
    expect(await f.outcomeRepo.findByUserAndServer('target', 'guild')).toHaveLength(1);
    expect((await f.reports.findById(f.report.id))?.status).toBe('actioned');
    expect(f.queue.deleteCaseMirror).toHaveBeenCalledWith(event.id);
    expect(f.ban).toHaveBeenCalledTimes(1);
  });

  it('removes obsolete successful role work after moderator verification wins', async () => {
    const f = await fixture();
    await seedPendingMember(f);
    const event = await f.createPendingCase();

    const roleAssignment = createPausePoint();
    let restricted = false;
    f.roles.assignCaseRole.mockImplementation(async () => {
      roleAssignment.arrive();
      await roleAssignment.gate;
      restricted = true;
      return true;
    });
    f.roles.removeCaseRole.mockImplementation(async () => {
      restricted = false;
      return true;
    });
    const applying = f.moderation.applyCaseRole(f.member, f.moderator);
    await roleAssignment.reached;
    try {
      expect(await f.moderation.verifyUser(f.member, f.moderator)).toBe(true);
    } finally {
      roleAssignment.resume();
    }
    await applying;
    expect(restricted).toBe(false);
    await expectVerifiedWithoutCaseRole(f, event.id);
  });

  it.each([
    'configured-role-changed',
    'other-pending-case',
    'active-ban',
    'terminal-ban',
    'later-join',
    'discord-later-join',
    'newer-restriction',
    'remove-failure',
    'quarantine',
    'quarantine-failure',
    'restriction-during-removal',
    'restriction-during-restoration',
  ])('bounds superseded role compensation: %s', async (mode) => {
    const restore = jest.fn().mockResolvedValue({
      status: 'no_active_snapshot',
      snapshotId: null,
      attemptedRoleIds: [],
      restoredRoleIds: [],
      skippedRoles: [],
      failedRestores: [],
    });
    const quarantine = {
      quarantineMember: jest.fn().mockResolvedValue({
        status: 'quarantined',
        mode: 'enforce',
        snapshotId: 'snapshot',
        originalRoleIds: ['privilege'],
        plannedRoleIds: ['privilege'],
        removedRoleIds: ['privilege'],
        skippedRoles: [],
        failedRemovals: [],
      }),
      restoreMemberRoles: restore,
    };
    const useQuarantine = mode.includes('quarantine') || mode.includes('restoration');
    const f = await fixture(
      true,
      useQuarantine ? (quarantine as unknown as IRoleQuarantineService) : undefined
    );
    await seedPendingMember(f);
    const event = await f.createPendingCase();

    const roleAssignment = createPausePoint();
    let restricted = false;
    f.roles.assignCaseRole.mockImplementationOnce(async () => {
      roleAssignment.arrive();
      await roleAssignment.gate;
      restricted = true;
      return true;
    });
    f.roles.assignCaseRole.mockImplementation(async () => {
      restricted = true;
      return true;
    });
    f.roles.removeCaseRole.mockImplementation(async () => {
      restricted = false;
      return true;
    });
    const applying = f.moderation
      .applyCaseRole(f.member, f.moderator)
      .catch((error: unknown) => error);
    await roleAssignment.reached;
    try {
      await f.moderation.verifyUser(f.member, f.moderator);
      f.roles.removeCaseRole.mockClear();
      await changeRestrictionDuringAssignment(f, event.id, mode);
      if (mode === 'remove-failure') f.roles.removeCaseRole.mockResolvedValue(false);
      if (mode === 'restriction-during-removal')
        f.roles.removeCaseRole.mockImplementation(async () => {
          restricted = false;
          await f.cases.createFromDetection(null, 'guild', 'target', VerificationStatus.PENDING);
          return true;
        });
      if (useQuarantine)
        restore.mockImplementation(async (_member, _moderator, fence) => {
          if (mode === 'quarantine-failure') throw new Error('restore denied');
          if (mode === 'restriction-during-restoration')
            await f.cases.createFromDetection(null, 'guild', 'target', VerificationStatus.PENDING);
          const allowed = await fence.canRestoreRole();
          expect(allowed).toBe(mode !== 'restriction-during-restoration');
          return {
            status: allowed ? 'restored' : 'held_pending_case',
            snapshotId: 'snapshot',
            attemptedRoleIds: ['privilege'],
            restoredRoleIds: allowed ? ['privilege'] : [],
            skippedRoles: [],
            failedRestores: [],
          };
        });
    } finally {
      roleAssignment.resume();
    }
    const result = await applying;
    const fails = ['remove-failure', 'quarantine-failure'].includes(mode);
    if (fails) expect(result).toBeInstanceOf(Error);
    else expect(result).toBe(true);
    const releases = ['configured-role-changed', 'quarantine', 'quarantine-failure'].includes(mode);
    expect(restricted).toBe(!releases);
    if (releases || fails || mode.startsWith('restriction-during'))
      expect(f.roles.removeCaseRole).toHaveBeenCalledWith(f.member, 'case-role');
    else expect(f.roles.removeCaseRole).not.toHaveBeenCalled();
    expect(f.roles.assignCaseRole).toHaveBeenNthCalledWith(1, f.member, 'case-role');
    expect((await f.cases.findById(event.id))?.status).toBe(
      mode === 'terminal-ban' ? 'banned' : 'verified'
    );
    if (!['terminal-ban', 'newer-restriction'].includes(mode))
      expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
        verification_status: 'verified',
        case_role_active: false,
      });
  });
});
