import type { ActionContext, CaseOutcome } from '@drasil/application';
import { PermissionFlagsBits, type Client, type Guild } from 'discord.js';
import { inject, injectable } from 'inversify';
import type { BotApplication } from '../application/createBotApplication';
import type { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import type {
  CaseAutoDismissal,
  ICaseAutoDismissalRepository,
  UnreportedCaseAutoDismissal,
} from '../repositories/CaseAutoDismissalRepository';
import type { IVerificationEventRepository } from '../repositories/VerificationEventRepository';
import type { IRoleQuarantineSnapshotRepository } from '../repositories/RoleQuarantineSnapshotRepository';
import { Server, VerificationStatus } from '../repositories/types';
import { getCaseAutoDismissSettings } from '../utils/caseReviewReminderSettings';
import {
  classifyDismissal,
  errorDetail,
  observeMember,
  type DismissalClassification,
  type DismissalEvidence,
  type MemberObservation,
} from './staleCaseDismissal/outcome';
import {
  planStaleCases,
  readPolicyEpoch,
  staleWarningPatch,
  policyFingerprint,
  type StaleCasePolicyEpoch,
  type StaleCaseWarning,
  type StaleMemberDismissal,
} from './staleCaseDismissal/policy';

// At most 10 automated closes per server per 15-minute run; raise if backlogs persist.
export const MAX_STALE_DISMISSALS_PER_RUN = 10;
/** A started attempt older than this was interrupted; it is completed as unknown and reported. */
// Several sweep intervals, so a slow close is not mistaken for a crashed one.
export const STALE_DISMISSAL_IN_FLIGHT_MS = 60 * 60 * 1000;
/** A backlog is warned over several reminders instead of flooding the staff channel. */
export const MAX_STALE_WARNINGS_PER_REPORT = 30;
const STALE_CASE_SOURCE = 'stale_case_dismissal';

export interface StaleCaseDigest {
  readonly warnings: readonly StaleCaseWarning[];
  /** Cases due a warning that wait for a later reminder. */
  readonly deferredWarnings?: number;
  readonly dismissals: readonly UnreportedCaseAutoDismissal[];
}

export interface IStaleCaseDismissalService {
  /** Applies due closures and returns what the next admin digest must report. */
  sweep(server: Server, now: Date): Promise<StaleCaseDigest>;
  /** Returns false when a delivery could not be persisted, so the caller stops sending. */
  recordWarnings(warnings: readonly StaleCaseWarning[], warnedAt: Date): Promise<boolean>;
  markReported(ids: readonly string[], reportedAt: Date): Promise<boolean>;
  /** Call before sending closures; false means the send must not happen. */
  beginReport(ids: readonly string[]): Promise<boolean>;
  /** Call when that send is known to have failed. */
  releaseReport(ids: readonly string[]): Promise<void>;
}

@injectable()
export class StaleCaseDismissalService implements IStaleCaseDismissalService {
  constructor(
    @inject(TYPES.CaseAutoDismissalRepository)
    private readonly dismissals: ICaseAutoDismissalRepository,
    @inject(TYPES.VerificationEventRepository)
    private readonly cases: IVerificationEventRepository,
    @inject(TYPES.ConfigService) private readonly configService: IConfigService,
    @inject(TYPES.DiscordClient) private readonly client: Client,
    @inject(TYPES.BotApplication) private readonly application: Pick<BotApplication, 'cases'>,
    @inject(TYPES.RoleQuarantineSnapshotRepository)
    private readonly snapshots: Pick<IRoleQuarantineSnapshotRepository, 'findActiveByServerAndUser'>
  ) {}

  public async sweep(server: Server, now: Date): Promise<StaleCaseDigest> {
    let warnings: StaleCaseWarning[] = [];
    await this.dismissals.expireInterrupted(
      server.guild_id,
      new Date(now.getTime() - STALE_DISMISSAL_IN_FLIGHT_MS),
      now
    );
    const epoch = await this.observePolicy(server, now);
    if (epoch?.enabled) {
      const plan = planStaleCases(
        await this.cases.findPendingByServer(server.guild_id),
        await this.dismissals.findPendingCaseFacts(server.guild_id, now),
        epoch,
        now
      );
      // Longest-idle first, so the cases closest to closing are warned first.
      warnings = [...plan.warnings].sort(
        (left, right) => left.lastActivityAt.getTime() - right.lastActivityAt.getTime()
      );
      for (const member of plan.dismissible.slice(0, MAX_STALE_DISMISSALS_PER_RUN)) {
        await this.dismissMember(server.guild_id, member, epoch, now).catch((error) => {
          console.error(
            `Failed to run inactivity closure for ${member.userId} in guild ${server.guild_id}:`,
            error
          );
        });
      }
    }
    return {
      warnings: warnings.slice(0, MAX_STALE_WARNINGS_PER_REPORT),
      deferredWarnings: Math.max(0, warnings.length - MAX_STALE_WARNINGS_PER_REPORT),
      dismissals: await this.dismissals.findUnreported(server.guild_id),
    };
  }

  public async recordWarnings(
    warnings: readonly StaleCaseWarning[],
    warnedAt: Date
  ): Promise<boolean> {
    let persisted = true;
    for (const warning of warnings) {
      // A changed case rejects the patch; its next selection decides whether to warn again.
      await this.cases
        .patchMetadata(warning.event.id, staleWarningPatch(warning, warnedAt), {
          touchUpdatedAt: false,
          expectedCaseRevision: warning.event.case_revision,
        })
        .catch((error) => {
          persisted = false;
          console.error(`Failed to record inactivity warning for case ${warning.event.id}:`, error);
        });
    }
    return persisted;
  }

  public async beginReport(ids: readonly string[]): Promise<boolean> {
    return this.dismissals.beginReport(ids).then(
      () => true,
      (error) => {
        console.error(`Failed to begin an inactivity closure report (${ids.join(', ')}):`, error);
        return false;
      }
    );
  }

  public async releaseReport(ids: readonly string[]): Promise<void> {
    // An unreleased entry is listed once more as possibly reported, never dropped.
    await this.dismissals.releaseReport(ids).catch((error) => {
      console.error(`Failed to release an inactivity closure report (${ids.join(', ')}):`, error);
    });
  }

  public async markReported(ids: readonly string[], reportedAt: Date): Promise<boolean> {
    return this.dismissals.markReported(ids, reportedAt).then(
      () => true,
      (error) => {
        console.error(`Failed to mark inactivity closures reported (${ids.join(', ')}):`, error);
        return false;
      }
    );
  }

  // A failed stamp leaves the policy unobserved for this run, so nothing is warned or closed.
  private async observePolicy(server: Server, now: Date): Promise<StaleCasePolicyEpoch | null> {
    const policy = getCaseAutoDismissSettings(server.settings);
    const { epoch, stamp } = readPolicyEpoch({ ...server.settings }, policy, now);
    if (!stamp) return epoch;
    try {
      await this.configService.updateServerSettings(server.guild_id, stamp);
      return epoch;
    } catch (error) {
      console.error(`Failed to stamp inactivity policy for guild ${server.guild_id}:`, error);
      return null;
    }
  }

  /** Re-reads policy, cases and activity, then repeats the selection for this member. */
  private async recheck(
    guildId: string,
    member: StaleMemberDismissal,
    epoch: StaleCasePolicyEpoch,
    now: Date
  ): Promise<{
    readonly dismissal: StaleMemberDismissal;
    readonly caseRoleId: string | null;
  } | null> {
    const server = await this.configService.getServerConfig(guildId, {
      forceRefresh: true,
      failOnReadError: true,
    });
    const fresh = readPolicyEpoch(
      { ...server.settings },
      getCaseAutoDismissSettings(server.settings),
      now
    );
    if (
      fresh.stamp ||
      !fresh.epoch.enabled ||
      fresh.epoch.inactivityDays !== epoch.inactivityDays ||
      fresh.epoch.since.getTime() !== epoch.since.getTime()
    )
      return null;
    const pending = (await this.cases.findByUserAndServer(member.userId, guildId)).filter(
      (event) => event.status === VerificationStatus.PENDING
    );
    const facts = await this.dismissals.findPendingCaseFacts(guildId, now, member.userId);
    const dismissal = planStaleCases(pending, facts, fresh.epoch, now).dismissible.at(0);
    const unchanged =
      dismissal?.cases.length === member.cases.length &&
      dismissal.cases.every(
        (entry, index) =>
          entry.event.id === member.cases[index].event.id &&
          entry.event.case_revision === member.cases[index].event.case_revision &&
          entry.warningException === member.cases[index].warningException
      );
    return unchanged ? { dismissal, caseRoleId: server.case_role_id } : null;
  }

  private async dismissMember(
    guildId: string,
    member: StaleMemberDismissal,
    epoch: StaleCasePolicyEpoch,
    now: Date
  ): Promise<void> {
    const checked = await this.recheck(guildId, member, epoch, now);
    if (!checked) return;
    // A normal closure follows a delivered warning, which proves staff can be told. A closure
    // under an exception has no such proof, so Drasil must be able to post the report.
    if (
      checked.dismissal.cases.some((entry) => entry.warningException) &&
      !(await this.canPostReport(guildId))
    )
      return;
    const guild = await this.client.guilds.fetch(guildId);
    // Observe first: without a before-state nothing can be verified, so nothing is claimed.
    const before = await observeMember(guild, member.userId);
    if (before.kind === 'unavailable') {
      console.warn(
        `Skipped inactivity closure for ${member.userId} in guild ${guildId}; member state unavailable: ${before.error}`
      );
      return;
    }
    const claimed = await this.dismissals.claim({
      serverId: guildId,
      userId: member.userId,
      startedAt: now,
      policy: { seen: policyFingerprint(epoch), since: epoch.since.toISOString() },
      cases: checked.dismissal.cases.map((entry) => ({
        id: entry.event.id,
        revision: entry.event.case_revision,
        lastActivityAt: entry.lastActivityAt,
        warnedAt: entry.warnedAt,
        warningException: entry.warningException,
      })),
    });
    if (!claimed) return;
    const ids = claimed.map((record) => record.id);
    const classification = await this.closeAndObserve(
      guild,
      claimed,
      checked.dismissal,
      before,
      checked.caseRoleId,
      epoch,
      now
    );
    if (classification)
      await this.dismissals.complete(ids, classification.outcome, classification.detail, now);
    else await this.dismissals.release(ids);
  }

  private async canPostReport(guildId: string): Promise<boolean> {
    const channel = await this.configService.getAdminChannel(guildId).catch(() => undefined);
    const self = channel?.guild.members.me;
    if (!channel || !self) return false;
    return channel
      .permissionsFor(self)
      .has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]);
  }

  /** Returns null when the shared close refused a changed case before any effect. */
  private async closeAndObserve(
    guild: Guild,
    claimed: readonly CaseAutoDismissal[],
    dismissal: StaleMemberDismissal,
    before: Exclude<MemberObservation, { kind: 'unavailable' }>,
    caseRoleId: string | null,
    epoch: StaleCasePolicyEpoch,
    now: Date
  ): Promise<DismissalClassification | null> {
    const newest = dismissal.cases[0];
    // One close resolves every case of the member, so one excepted case marks the whole action.
    const exception = dismissal.cases.find((entry) => entry.warningException)?.warningException;
    const context: ActionContext = {
      guildId: guild.id,
      requestId: claimed[0].id,
      source: STALE_CASE_SOURCE,
      actor: { kind: 'system', purpose: 'stale_case_dismissal' },
    };
    let closeError: string | null = null;
    let outcome: CaseOutcome | null = null;
    try {
      const result = await this.application.cases.execute(
        context,
        {
          kind: 'close_case_no_action',
          targetUserId: dismissal.userId,
          caseId: newest.event.id,
          automation: {
            reason: 'inactivity',
            inactivityDays: epoch.inactivityDays,
            lastActivityAt: newest.lastActivityAt.toISOString(),
            ...(exception ? { warningException: exception } : {}),
          },
        },
        { caseId: newest.event.id, revision: newest.event.case_revision }
      );
      if (result.kind === 'denied' && result.code === 'stale_state') return null;
      if (result.kind === 'denied') closeError = `denied:${result.code}`;
      else outcome = result.outcome;
    } catch (error) {
      closeError = errorDetail(error);
    }
    const after = await observeMember(guild, dismissal.userId);
    const activeSnapshot = await this.snapshots
      .findActiveByServerAndUser(guild.id, dismissal.userId)
      .then((snapshot) => snapshot !== null)
      .catch(() => null);
    const cases = await Promise.all(
      dismissal.cases.map((entry) => this.cases.findById(entry.event.id).catch(() => null))
    );
    return classifyDismissal({
      before,
      after,
      activeSnapshot,
      caseRoleId,
      closeError,
      cases,
      startedAt: now,
      roleGate: roleGateEvidence(outcome),
    });
  }
}

const NO_ROLE_GATE = { results: [], warnings: [] };

/** Null when a configured role gate could not run; empty when the server has none to apply. */
function roleGateEvidence(outcome: CaseOutcome | null): DismissalEvidence['roleGate'] {
  if (outcome?.kind !== 'close_case_no_action') return NO_ROLE_GATE;
  return outcome.roleGateUnconfirmed ? null : (outcome.roleGateResult ?? NO_ROLE_GATE);
}
