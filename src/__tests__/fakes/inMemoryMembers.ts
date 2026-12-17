import type {
  IServerMemberRepository,
  CaseRoleApplicationCompletion,
  DiscordMemberPendingStateUpdate,
  PendingScreeningEpisode,
} from '../../repositories/ServerMemberRepository';
import type { IUserRepository } from '../../repositories/UserRepository';
import { verification_status } from '../../db/prisma';
import { ServerMember, User, VerificationStatus } from '../../repositories/types';

export class InMemoryUserRepository implements IUserRepository {
  private users = new Map<string, User>();

  private buildUser(discordId: string, data: Partial<User>): User {
    const now = new Date().toISOString();
    return {
      discord_id: discordId,
      username: data.username ?? null,
      created_at: data.created_at ?? now,
      updated_at: data.updated_at ?? now,
      created_by: data.created_by ?? null,
      updated_by: data.updated_by ?? null,
      global_reputation_score: data.global_reputation_score,
      account_created_at: data.account_created_at ?? null,
      metadata: data.metadata,
      suspicious_server_count: data.suspicious_server_count ?? 0,
      first_flagged_at: data.first_flagged_at ?? null,
    };
  }

  async findById(id: string): Promise<User | null> {
    return this.findByDiscordId(id);
  }

  async findByDiscordId(discordId: string): Promise<User | null> {
    const user = this.users.get(discordId);
    return user ? { ...user } : null;
  }

  async upsertByDiscordId(discordId: string, data: Partial<User>): Promise<User> {
    const existing = this.users.get(discordId);
    const updated = existing
      ? {
          ...existing,
          ...data,
          updated_at: new Date().toISOString(),
        }
      : this.buildUser(discordId, data);
    this.users.set(discordId, updated);
    return { ...updated };
  }

  async updateReputationScore(discordId: string, score: number): Promise<User | null> {
    const existing = this.users.get(discordId);
    if (!existing) {
      return null;
    }
    const updated = {
      ...existing,
      global_reputation_score: score,
      updated_at: new Date().toISOString(),
    };
    this.users.set(discordId, updated);
    return { ...updated };
  }

  async findByReputationBelow(threshold: number): Promise<User[]> {
    return Array.from(this.users.values())
      .filter((user) => (user.global_reputation_score ?? 0) < threshold)
      .map((user) => ({ ...user }));
  }

  async incrementSuspiciousServerCount(discordId: string): Promise<User | null> {
    const existing = this.users.get(discordId);
    if (!existing) {
      return null;
    }
    const updated = {
      ...existing,
      suspicious_server_count: (existing.suspicious_server_count ?? 0) + 1,
      updated_at: new Date().toISOString(),
    };
    this.users.set(discordId, updated);
    return { ...updated };
  }

  async decrementSuspiciousServerCount(discordId: string): Promise<User | null> {
    const existing = this.users.get(discordId);
    if (!existing) {
      return null;
    }
    const newCount = Math.max(0, (existing.suspicious_server_count ?? 0) - 1);
    const updated = {
      ...existing,
      suspicious_server_count: newCount,
      updated_at: new Date().toISOString(),
    };
    this.users.set(discordId, updated);
    return { ...updated };
  }

  async setFirstFlagged(discordId: string, timestamp?: string): Promise<User | null> {
    const existing = this.users.get(discordId);
    if (!existing) {
      return null;
    }
    if (existing.first_flagged_at) {
      return { ...existing };
    }
    const updated = {
      ...existing,
      first_flagged_at: timestamp ?? new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.users.set(discordId, updated);
    return { ...updated };
  }

  async findUsersFlaggedInMultipleServers(threshold: number = 2): Promise<User[]> {
    return Array.from(this.users.values())
      .filter((user) => (user.suspicious_server_count ?? 0) >= threshold)
      .map((user) => ({ ...user }));
  }

  async getOrCreateUser(
    discordId: string,
    username?: string,
    accountCreatedAt?: Date
  ): Promise<User> {
    const existing = this.users.get(discordId);
    if (existing) {
      const updated = {
        ...existing,
        username: username ?? existing.username,
        account_created_at: accountCreatedAt
          ? accountCreatedAt.toISOString()
          : existing.account_created_at,
        updated_at: new Date().toISOString(),
      };
      this.users.set(discordId, updated);
      return { ...updated };
    }

    const newUser = this.buildUser(discordId, {
      username: username ?? 'Unknown User',
      global_reputation_score: 100,
      account_created_at: accountCreatedAt ? accountCreatedAt.toISOString() : null,
    });
    this.users.set(discordId, newUser);
    return { ...newUser };
  }
}

const newMemberDefaults = {
  message_count: 0,
  case_role_active: false,
  reputation_score: 0,
  verification_status: VerificationStatus.PENDING,
  discord_member_pending: false,
} satisfies Partial<ServerMember>;

export class InMemoryServerMemberRepository implements IServerMemberRepository {
  private members = new Map<string, ServerMember>();

  private key(serverId: string, userId: string): string {
    return `${serverId}:${userId}`;
  }

  async findByServerAndUser(serverId: string, userId: string): Promise<ServerMember | null> {
    const member = this.members.get(this.key(serverId, userId));
    return member ? { ...member } : null;
  }

  async completeCaseRoleApplication(
    serverId: string,
    userId: string,
    input: CaseRoleApplicationCompletion
  ): Promise<boolean> {
    const member = await this.findByServerAndUser(serverId, userId);
    if (
      member &&
      (member.verification_status === VerificationStatus.BANNED ||
        (member.last_status_change && member.last_status_change > input.startedAt) ||
        member.join_date?.getTime() !== input.joinedAt?.getTime())
    )
      return false;
    await this.upsertMember(serverId, userId, {
      case_role_active: true,
      verification_status: VerificationStatus.PENDING,
      last_status_change: input.startedAt,
      updated_by: input.moderatorId,
    });
    return true;
  }
  async canReleaseSupersededCaseRole(
    serverId: string,
    userId: string,
    input: CaseRoleApplicationCompletion
  ): Promise<boolean> {
    const member = await this.findByServerAndUser(serverId, userId);
    return Boolean(
      input.joinedAt &&
      member?.join_date?.getTime() === input.joinedAt.getTime() &&
      !member.case_role_active &&
      (member.verification_status === VerificationStatus.VERIFIED ||
        member.verification_status === VerificationStatus.CLOSED_NO_ACTION) &&
      member.last_status_change &&
      member.last_status_change >= input.startedAt
    );
  }
  async markBannedIfNotNewer(
    serverId: string,
    userId: string,
    confirmedAt: Date,
    joinedAt: Date | null
  ): Promise<boolean> {
    const member = await this.findByServerAndUser(serverId, userId);
    if (
      !member ||
      (member.last_status_change && member.last_status_change > confirmedAt) ||
      (member.join_date && member.join_date.getTime() !== joinedAt?.getTime())
    )
      return false;
    await this.upsertMember(serverId, userId, {
      verification_status: VerificationStatus.BANNED,
      case_role_active: false,
      last_status_change: confirmedAt,
    });
    return true;
  }
  async upsertMember(
    serverId: string,
    userId: string,
    data: Partial<ServerMember>
  ): Promise<ServerMember> {
    const existing = this.members.get(this.key(serverId, userId));
    const value = <K extends keyof ServerMember>(
      field: K,
      fallback: ServerMember[K]
    ): ServerMember[K] => data[field] ?? existing?.[field] ?? fallback;

    const updated: ServerMember = {
      server_id: serverId,
      user_id: userId,

      join_date: value('join_date', null),
      reputation_score: value('reputation_score', newMemberDefaults.reputation_score),
      case_role_active: value('case_role_active', newMemberDefaults.case_role_active),
      last_verified_at: value('last_verified_at', null),
      last_message_at: value('last_message_at', null),
      message_count: value('message_count', newMemberDefaults.message_count),
      verification_status: value('verification_status', newMemberDefaults.verification_status),
      last_status_change: value('last_status_change', null),
      discord_member_pending: value(
        'discord_member_pending',
        newMemberDefaults.discord_member_pending
      ),
      discord_member_pending_since: value('discord_member_pending_since', null),
      discord_member_pending_cleared_at: value('discord_member_pending_cleared_at', null),
      discord_member_pending_last_checked_at: value('discord_member_pending_last_checked_at', null),
      discord_member_pending_digest_sent_at: value('discord_member_pending_digest_sent_at', null),
      created_by: value('created_by', null),
      updated_by: value('updated_by', null),
    };
    this.members.set(this.key(serverId, userId), updated);
    return { ...updated };
  }

  async markVerifiedIfNoPendingCase(
    serverId: string,
    userId: string,
    input: { lastStatusChange?: Date; lastVerifiedAt: string; updatedBy: string }
  ): Promise<ServerMember | null> {
    return this.upsertMember(serverId, userId, {
      case_role_active: false,
      verification_status: VerificationStatus.VERIFIED,
      last_verified_at: input.lastVerifiedAt,
      ...(input.lastStatusChange ? { last_status_change: input.lastStatusChange } : {}),
      updated_by: input.updatedBy,
    });
  }

  async findByServer(serverId: string): Promise<ServerMember[]> {
    return Array.from(this.members.values())
      .filter((member) => member.server_id === serverId)
      .map((member) => ({ ...member }));
  }

  async findByUser(userId: string): Promise<ServerMember[]> {
    return Array.from(this.members.values())
      .filter((member) => member.user_id === userId)
      .map((member) => ({ ...member }));
  }

  async findCaseRoleActiveMembers(serverId: string): Promise<ServerMember[]> {
    return Array.from(this.members.values())
      .filter((member) => member.server_id === serverId && member.case_role_active)
      .map((member) => ({ ...member }));
  }

  async updateReputationScore(
    serverId: string,
    userId: string,
    score: number
  ): Promise<ServerMember | null> {
    const existing = this.members.get(this.key(serverId, userId));
    if (!existing) {
      return null;
    }
    const updated = {
      ...existing,
      reputation_score: score,
    };
    this.members.set(this.key(serverId, userId), updated);
    return { ...updated };
  }

  async findLongPendingDiscordMembers(
    serverId: string,
    pendingSinceBefore: Date,
    limit = 100
  ): Promise<ServerMember[]> {
    return Array.from(this.members.values())
      .filter(
        (member) =>
          member.server_id === serverId &&
          member.discord_member_pending &&
          member.discord_member_pending_since !== null &&
          member.discord_member_pending_since.getTime() <= pendingSinceBefore.getTime()
      )
      .sort(
        (left, right) =>
          (left.discord_member_pending_since?.getTime() ?? 0) -
          (right.discord_member_pending_since?.getTime() ?? 0)
      )
      .slice(0, limit)
      .map((member) => ({ ...member }));
  }

  async findLongPendingDiscordMembersNeedingDigest(
    serverId: string,
    pendingSinceBefore: Date,
    limit = 25
  ): Promise<ServerMember[]> {
    return (await this.findLongPendingDiscordMembers(serverId, pendingSinceBefore, limit)).filter(
      (member) => member.discord_member_pending_digest_sent_at === null
    );
  }

  async markDiscordMemberPendingDigestSent(
    serverId: string,
    episodes: PendingScreeningEpisode[],
    sentAt: Date = new Date()
  ): Promise<number> {
    const since = new Map(
      episodes.map(({ userId, pendingSince }) => [userId, pendingSince.getTime()])
    );
    let updatedCount = 0;
    for (const [key, member] of this.members.entries()) {
      if (
        member.server_id !== serverId ||
        !member.discord_member_pending ||
        member.discord_member_pending_digest_sent_at ||
        !member.discord_member_pending_since ||
        since.get(member.user_id) !== member.discord_member_pending_since.getTime()
      ) {
        continue;
      }
      this.members.set(key, {
        ...member,
        discord_member_pending_digest_sent_at: sentAt,
        discord_member_pending_last_checked_at: sentAt,
      });
      updatedCount += 1;
    }
    return updatedCount;
  }

  async updateCaseRoleStatus(
    serverId: string,
    userId: string,
    caseRoleActive: boolean,
    verificationStatus: verification_status,
    _reason?: string,
    moderatorId?: string
  ): Promise<ServerMember | null> {
    const existing = this.members.get(this.key(serverId, userId));
    if (!existing) {
      return null;
    }
    const updated = {
      ...existing,
      case_role_active: caseRoleActive,
      verification_status: verificationStatus as VerificationStatus,
      last_status_change: new Date(),
      updated_by: moderatorId ?? null,
    };
    this.members.set(this.key(serverId, userId), updated);
    return { ...updated };
  }

  async incrementMessageCount(serverId: string, userId: string): Promise<ServerMember | null> {
    const existing = this.members.get(this.key(serverId, userId));
    if (!existing) {
      return null;
    }
    const updated = {
      ...existing,
      message_count: (existing.message_count ?? 0) + 1,
      last_message_at: new Date().toISOString(),
    };
    this.members.set(this.key(serverId, userId), updated);
    return { ...updated };
  }

  async getOrCreateMember(
    serverId: string,
    userId: string,
    joinDate?: Date
  ): Promise<ServerMember> {
    const existing = await this.findByServerAndUser(serverId, userId);
    if (existing) {
      if (joinDate && existing.join_date?.getTime() !== joinDate.getTime()) {
        return this.upsertMember(serverId, userId, { join_date: joinDate });
      }
      return existing;
    }
    return this.upsertMember(serverId, userId, {
      join_date: joinDate ?? new Date(),
      ...newMemberDefaults,
    });
  }

  async updateDiscordMemberPendingState(
    serverId: string,
    userId: string,
    pending: boolean,
    observedAt: Date = new Date()
  ): Promise<DiscordMemberPendingStateUpdate | null> {
    const existing = this.members.get(this.key(serverId, userId));
    if (!existing) {
      return null;
    }

    const wasPending = existing.discord_member_pending === true;
    const updated: ServerMember = {
      ...existing,
      discord_member_pending: pending,
      discord_member_pending_since: pending
        ? (existing.discord_member_pending_since ?? observedAt)
        : null,
      discord_member_pending_cleared_at:
        !pending && wasPending ? observedAt : existing.discord_member_pending_cleared_at,
      discord_member_pending_last_checked_at: observedAt,
      discord_member_pending_digest_sent_at:
        pending && !wasPending ? null : existing.discord_member_pending_digest_sent_at,
    };
    this.members.set(this.key(serverId, userId), updated);
    return {
      member: { ...updated },
      wasPending,
      isPending: pending,
      pendingChanged: wasPending !== pending,
    };
  }
}
