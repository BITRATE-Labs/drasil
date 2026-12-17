import { GuildMember, Role } from 'discord.js';
import { IConfigService } from '../../config/ConfigService';
import { VerificationEvent, VerificationStatus } from '../../repositories/types';
import { roleMember } from '../fakes/roleMember';
import { RoleQuarantineService } from '../../services/RoleQuarantineService';
import { InMemoryRoleQuarantineSnapshotRepository } from '../fakes/inMemoryRepositories';

interface FakeRoleOptions {
  id: string;
  name?: string;
  managed?: boolean;
  botId?: string;
  position?: number;
  permissions?: readonly bigint[];
}

export const createRole = (options: FakeRoleOptions): Role => {
  const permissionSet = new Set(options.permissions ?? []);
  return {
    id: options.id,
    name: options.name ?? options.id,
    managed: options.managed ?? false,
    position: options.position ?? 1,
    tags: options.botId ? { botId: options.botId } : {},
    permissions: {
      bitfield: [...permissionSet].reduce((bits, permission) => bits | permission, 0n),
      has: jest.fn((permission: bigint) => permissionSet.has(permission)),
    },
  } as unknown as Role;
};

export function removedRoleSnapshot(verificationEventId: string, roleId: string) {
  return {
    serverId: 'guild-1',
    userId: 'user-1',
    verificationEventId,
    mode: 'on' as const,
    originalRoleIds: [roleId],
    plannedRoleIds: [roleId],
    removedRoleIds: [roleId],
  };
}

export const createVerificationEvent = (): VerificationEvent =>
  ({
    id: 'verification-1',
    server_id: 'guild-1',
    user_id: 'user-1',
    detection_event_id: 'detection-1',
    thread_id: null,
    private_evidence_thread_id: null,
    notification_channel_id: null,
    notification_message_id: null,
    status: VerificationStatus.PENDING,
    created_at: new Date(),
    updated_at: new Date(),
    resolved_at: null,
    resolved_by: null,
    notes: null,
    metadata: {},
  }) as VerificationEvent;

export const createConfigService = (
  settings: Record<string, unknown>,
  caseRoleId = 'case-role'
): IConfigService =>
  ({
    getServerConfig: jest.fn().mockResolvedValue({
      guild_id: 'guild-1',
      case_role_id: caseRoleId,
      settings,
    }),
  }) as unknown as IConfigService;

export const createMember = (
  memberRoles: readonly Role[],
  guildRoles: readonly Role[] = memberRoles
): GuildMember => {
  const botMember = {
    roles: {
      highest: {
        position: 100,
        comparePositionTo: jest.fn(
          (role: Role) => 100 - (role as Role & { position: number }).position
        ),
      },
    },
  };

  return roleMember(memberRoles, guildRoles, botMember);
};

export function quarantineService(
  snapshots: InMemoryRoleQuarantineSnapshotRepository,
  mode: 'on' | 'off' | 'audit_only'
) {
  return new RoleQuarantineService(createConfigService({ role_quarantine_mode: mode }), snapshots);
}
