import { metadataToRecord } from '../../utils/metadataRecord';
import { GuildMember, User } from 'discord.js';
import { CaseRoleApplicationCompletion } from '../../repositories/ServerMemberRepository';
import { confirmTrapRepair } from '../captcha/trapRelease';
import { VerificationEvent, VerificationStatus } from '../../repositories/types';
import { RoleQuarantineAppliedEffects } from '../RoleQuarantineService';
import type { UserModerationDependencies } from './dependencies';
import {
  tryApplyRoleQuarantine,
  shouldRollbackRoleQuarantine,
  tryRestoreRoleQuarantine,
} from './quarantine';

interface RoleApplication {
  verificationEvent: VerificationEvent;
  roleId: string;
  joinedAt: Date | null;
  applicationStartedAt: Date;
  moderator?: User;
  roleQuarantineMetadata: Record<string, unknown> | null;
  quarantineEffects?: RoleQuarantineAppliedEffects;
}

async function finishRoleApplication(
  deps: UserModerationDependencies,
  member: GuildMember,
  application: RoleApplication
): Promise<void> {
  const {
    verificationEvent,
    roleId,
    joinedAt,
    applicationStartedAt,
    moderator,
    roleQuarantineMetadata,
    quarantineEffects,
  } = application;
  const completion = {
    caseId: verificationEvent.id,
    joinedAt,
    startedAt: applicationStartedAt,
    moderatorId: moderator?.id,
    ...(roleId && metadataToRecord(verificationEvent.metadata).trap_protocol_revision !== undefined
      ? { trapCaseRoleId: roleId }
      : {}),
  };
  const completed = await deps.serverMemberRepository.completeCaseRoleApplication(
    member.guild.id,
    member.id,
    completion
  );
  if (completed && roleId)
    await confirmTrapRepair(verificationEvent, member, roleId, deps.verificationEventRepository);
  if (!completed && roleId)
    await releaseSupersededCaseRole(
      deps,
      member,
      verificationEvent,
      completion,
      roleId,
      roleQuarantineMetadata,
      moderator,
      quarantineEffects
    );
}

/**
 * Applies the case role and updates the active case state.
 */
export async function applyCaseRole(
  deps: UserModerationDependencies,
  member: GuildMember,
  moderator?: User
): Promise<boolean> {
  try {
    const roleId = await deps.roleManager.getCaseRoleId(member.guild.id);
    if (!roleId) throw new Error('No case role ID configured');
    await deps.roleManager.assertSafeCaseRole(member, roleId);
    const applicationStartedAt = new Date();
    const membership = await deps.serverMemberRepository.findByServerAndUser(
      member.guild.id,
      member.id
    );
    const joinedAt = member.joinedAt ?? membership?.join_date ?? null;
    let verificationEvent = await deps.verificationEventRepository.findActiveByUserAndServer(
      member.id,
      member.guild.id
    );
    let roleQuarantineMetadata: Record<string, unknown> | null = null;
    let quarantineEffects: RoleQuarantineAppliedEffects | undefined;

    if (!verificationEvent) {
      console.warn(`ApplyCaseRole called for ${member.user.tag} but no active case was found.`);
    } else if (verificationEvent.status !== VerificationStatus.PENDING) {
      verificationEvent.status = VerificationStatus.PENDING;
      await deps.verificationEventRepository.update(verificationEvent.id, verificationEvent);
    }

    if (verificationEvent) {
      const quarantineResult = await tryApplyRoleQuarantine(
        deps,
        member,
        verificationEvent,
        moderator
      );
      verificationEvent = quarantineResult.verificationEvent;
      roleQuarantineMetadata = quarantineResult.metadata;
      quarantineEffects = quarantineResult.appliedEffects;
    }

    const rollbackRoleQuarantine = async (): Promise<void> => {
      if (!verificationEvent || !shouldRollbackRoleQuarantine(roleQuarantineMetadata)) {
        return;
      }

      const rollbackResult = await tryRestoreRoleQuarantine(
        deps,
        member,
        verificationEvent,
        moderator
      );
      verificationEvent = rollbackResult.verificationEvent ?? verificationEvent;
    };

    let roleAssigned: boolean;
    try {
      roleAssigned = await deps.roleManager.assignCaseRole(member, roleId);
    } catch (assignError) {
      await rollbackRoleQuarantine();
      throw assignError;
    }
    if (!roleAssigned) {
      await rollbackRoleQuarantine();
      throw new Error(`Failed to assign case role to ${member.user.tag}`);
    }

    if (verificationEvent) {
      await finishRoleApplication(deps, member, {
        verificationEvent,
        roleId,
        joinedAt,
        applicationStartedAt,
        moderator,
        roleQuarantineMetadata,
        quarantineEffects,
      });
    } else {
      await deps.serverMemberRepository.upsertMember(member.guild.id, member.id, {
        case_role_active: true,
        verification_status: VerificationStatus.PENDING,
        last_status_change: new Date(),
        updated_by: moderator?.id,
      });
    }

    console.log(`Successfully applied case role to ${member.user.tag}`);
    return true;
  } catch (error) {
    console.error(`Failed to apply case role to ${member.user.tag}:`, error);
    throw error;
  }
}

async function releaseSupersededCaseRole(
  deps: UserModerationDependencies,
  member: GuildMember,
  event: VerificationEvent,
  completion: CaseRoleApplicationCompletion,
  roleId: string,
  quarantineMetadata: Record<string, unknown> | null,
  moderator?: User,
  quarantineEffects?: RoleQuarantineAppliedEffects
): Promise<void> {
  const sameMembership = async (): Promise<GuildMember | null> => {
    try {
      const current = await member.guild.members.fetch({ user: member.id, force: true });
      return completion.joinedAt && current.joinedAt?.getTime() === completion.joinedAt.getTime()
        ? current
        : null;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10007)
        return null;
      throw error;
    }
  };
  const canRelease = async (): Promise<boolean> =>
    (await deps.serverMemberRepository.canReleaseSupersededCaseRole(
      member.guild.id,
      member.id,
      completion
    )) && Boolean(await sameMembership());
  const retainNewerRestriction = async (): Promise<void> => {
    const current = await sameMembership();
    if (current && !(await deps.roleManager.assignCaseRole(current, roleId)))
      throw new Error('Failed to retain newer case restriction');
  };
  if (!(await canRelease())) return;
  const current = await sameMembership();
  if (!current) return;
  if (!(await deps.roleManager.removeCaseRole(current, roleId)))
    throw new Error('Failed to remove superseded case role');
  // A new restriction can win while Discord processes removal. Keep its role.
  if (!(await canRelease())) {
    await retainNewerRestriction();
    return;
  }
  if (quarantineEffects || shouldRollbackRoleQuarantine(quarantineMetadata)) {
    const restored = await tryRestoreRoleQuarantine(
      deps,
      current,
      event,
      moderator,
      {
        canRestoreRole: canRelease,
      },
      quarantineEffects
    );
    if (!(await canRelease())) await retainNewerRestriction();
    if (
      restored.metadata?.status === 'failed' ||
      restored.metadata?.status === 'partially_restored' ||
      Number(restored.metadata?.failed_restore_count ?? 0) > 0
    ) {
      throw new Error('Failed to restore roles after superseded case setup');
    }
  }
}
