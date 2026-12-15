import { ChannelType, PermissionsBitField, type GuildMember } from 'discord.js';
import { CaptchaChallengePassEffect } from '../../repositories/types';
import type { TrapCheckBinding } from '../../repositories/trapCheck';

export function trapFixture(): TrapCheckBinding {
  return {
    serverId: '910000000000000001',
    userId: '910000000000000002',
    roleId: '910000000000000003',
    caseRoleId: '910000000000000004',
    verificationChannelId: '910000000000000005',
    adminChannelId: '910000000000000006',
    threadId: '910000000000000007',
    method: 'turnstile',
    methodRevision: 2,
    verificationEventId: 'case-1',
    caseRevision: 0,
    detectionId: 'detection-1',
    snapshotId: null,
    memberAccessRoleId: null,
    joinedAt: '2026-01-01T00:00:00.000Z',
    revision: 1,
    passEffect: CaptchaChallengePassEffect.VERIFY_TRAP_ONLY,
  };
}

export function trapMember(trap: TrapCheckBinding) {
  const permission = jest.fn().mockReturnValue(true);
  const bot = {
    id: '910000000000000099',
    permissions: { has: permission },
    roles: {
      highest: { position: 10, comparePositionTo: jest.fn().mockReturnValue(1) },
      cache: new Map(),
    },
  };
  const channel = (id: string) => ({
    id,
    type: ChannelType.GuildText,
    guildId: trap.serverId,
    permissionsFor: jest.fn().mockReturnValue({ has: permission }),
  });
  const thread = {
    ...channel(trap.threadId),
    type: ChannelType.PrivateThread,
    parentId: trap.verificationChannelId,
    archived: false,
    locked: false,
    isThread: () => true,
    members: { fetch: jest.fn().mockResolvedValue({ id: trap.userId }) },
  };
  const roles = new Map(
    [
      trap.caseRoleId,
      trap.roleId,
      ...(trap.memberAccessRoleId ? [trap.memberAccessRoleId] : []),
    ].map((id) => [
      id,
      {
        id,
        name: 'Fixture role',
        position: 1,
        managed: false,
        editable: true,
        permissions: { bitfield: 0n, has: jest.fn().mockReturnValue(false) },
        guild: { id: trap.serverId },
      },
    ])
  );
  const held = new Map(roles);
  if (trap.snapshotId) held.delete(trap.roleId);
  const fetchMember = jest.fn();
  const caseAllows = new Map<string, bigint>([
    [trap.adminChannelId, 0n],
    [trap.verificationChannelId, 0n],
  ]);
  const member = {
    id: trap.userId,
    user: { id: trap.userId, bot: false, username: 'example', tag: 'example' },
    joinedAt: new Date(trap.joinedAt),
    manageable: true,
    pending: false,
    roles: {
      cache: held,
      remove: jest.fn(async (role: { id: string } | string) =>
        held.delete(typeof role === 'string' ? role : role.id)
      ),
      add: jest.fn(),
    },
    guild: {
      id: trap.serverId,
      roles: { cache: roles, fetch: jest.fn(async (id: string) => roles.get(id)) },
      members: { me: bot, fetchMe: jest.fn().mockResolvedValue(bot), fetch: fetchMember },
      channels: {
        fetch: jest.fn(async (id?: string) =>
          id
            ? id === trap.threadId
              ? thread
              : channel(id)
            : new Map(
                Array.from(caseAllows, ([channelId, bits]) => [
                  channelId,
                  {
                    ...channel(channelId),
                    permissionOverwrites: {
                      cache: new Map([[trap.caseRoleId, { allow: new PermissionsBitField(bits) }]]),
                    },
                  },
                ])
              )
        ),
      },
    },
  };
  fetchMember.mockResolvedValue(member);
  return {
    member: member as unknown as GuildMember,
    roles,
    held,
    permission,
    bot,
    thread,
    fetchMember,
    caseAllows,
  };
}
