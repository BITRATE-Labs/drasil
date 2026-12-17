import { GuildMember, PartialGuildMember, User } from 'discord.js';
import { inject, injectable, optional } from 'inversify';
import { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import { IRoleQuarantineSnapshotRepository } from '../repositories/RoleQuarantineSnapshotRepository';
import { IVerificationEventRepository } from '../repositories/VerificationEventRepository';
import { VerificationEvent } from '../repositories/types';
import { ICaseRoleLockdownService } from './CaseRoleLockdownService';
import type {
  IRoleQuarantineService,
  RoleQuarantineApplyResult,
  RestrictionRepairFence,
  RoleQuarantinePreviewResult,
  QuarantineAttemptFence,
  RoleRestorationFence,
  RoleQuarantineAppliedEffects,
  RoleQuarantineRestoreResult,
  RoleQuarantineActiveCaseUpdateResult,
  RoleQuarantineAbandonResult,
} from './roleQuarantine/contracts';
import type { RoleQuarantineDependencies } from './roleQuarantine/dependencies';
import {
  quarantineMember,
  previewCompromisedAccount,
  quarantineCompromisedAccount,
} from './roleQuarantine/quarantine';
import { repairCaseRoles } from './roleQuarantine/repair';
import { restoreMemberRoles } from './roleQuarantine/restoration';
import { enforceActiveCaseRoleUpdate, abandonActiveSnapshot } from './roleQuarantine/activeCases';

@injectable()
export class RoleQuarantineService implements IRoleQuarantineService {
  public constructor(
    @inject(TYPES.ConfigService) private readonly configService: IConfigService,
    @inject(TYPES.RoleQuarantineSnapshotRepository)
    private readonly snapshotRepository: IRoleQuarantineSnapshotRepository,
    @inject(TYPES.VerificationEventRepository)
    @optional()
    private readonly verificationEventRepository?: IVerificationEventRepository,
    @inject(TYPES.CaseRoleLockdownService)
    @optional()
    private readonly caseRoleLockdownService?: ICaseRoleLockdownService
  ) {}

  private get dependencies(): RoleQuarantineDependencies {
    return {
      configService: this.configService,
      snapshotRepository: this.snapshotRepository,
      verificationEventRepository: this.verificationEventRepository,
      caseRoleLockdownService: this.caseRoleLockdownService,
      actions: this,
    };
  }

  public quarantineMember(
    member: GuildMember,
    verificationEvent: VerificationEvent,
    moderator?: User
  ): Promise<RoleQuarantineApplyResult> {
    return quarantineMember(this.dependencies, member, verificationEvent, moderator);
  }

  public repairCaseRoles(
    member: GuildMember,
    caseRecord: VerificationEvent,
    roleIds: readonly string[],
    actor: User,
    fence: RestrictionRepairFence
  ): Promise<RoleQuarantineApplyResult> {
    return repairCaseRoles(this.dependencies, member, caseRecord, roleIds, actor, fence);
  }

  public previewCompromisedAccount(member: GuildMember): Promise<RoleQuarantinePreviewResult> {
    return previewCompromisedAccount(this.dependencies, member);
  }

  public quarantineCompromisedAccount(
    member: GuildMember,
    verificationEvent: VerificationEvent,
    moderator: User,
    attemptFence: QuarantineAttemptFence
  ): Promise<RoleQuarantineApplyResult> {
    return quarantineCompromisedAccount(
      this.dependencies,
      member,
      verificationEvent,
      moderator,
      attemptFence
    );
  }

  public restoreMemberRoles(
    member: GuildMember,
    moderator?: User,
    fence?: RoleRestorationFence,
    appliedEffects?: RoleQuarantineAppliedEffects
  ): Promise<RoleQuarantineRestoreResult> {
    return restoreMemberRoles(this.dependencies, member, moderator, fence, appliedEffects);
  }

  public enforceActiveCaseRoleUpdate(
    oldMember: GuildMember | PartialGuildMember,
    newMember: GuildMember,
    verificationEvent: VerificationEvent
  ): Promise<RoleQuarantineActiveCaseUpdateResult> {
    return enforceActiveCaseRoleUpdate(this.dependencies, oldMember, newMember, verificationEvent);
  }

  public abandonActiveSnapshot(
    serverId: string,
    userId: string,
    reason: string,
    actorId?: string | null
  ): Promise<RoleQuarantineAbandonResult> {
    return abandonActiveSnapshot(this.dependencies, serverId, userId, reason, actorId);
  }
}

export {
  type RoleQuarantineApplyStatus,
  type RoleQuarantineRestoreStatus,
  type RoleQuarantineAbandonStatus,
  type RoleQuarantineActiveCaseUpdateStatus,
  type RoleQuarantineAppliedEffects,
  type RoleQuarantineApplyResult,
  type QuarantineAttemptFence,
  type RestrictionRepairFence,
  type RoleRestorationFence,
  RoleQuarantineApplyError,
  type RoleQuarantinePreviewResult,
  type RoleQuarantineRestoreResult,
  type RoleQuarantineAbandonResult,
  type RoleQuarantineActiveCaseUpdateResult,
  type IRoleQuarantineService,
} from './roleQuarantine/contracts';
