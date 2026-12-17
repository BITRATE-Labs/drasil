import { userActionContext } from '../../../packages/application/testing/userActionContext';
import { ModerationCommandHandler } from '../../controllers/ModerationCommandHandler';
import { handleSlashCommandConfirmationButton } from '../../utils/slashCommandConfirmations';
import { type ChatInputCommandInteraction, type ButtonInteraction } from 'discord.js';
import { ModerationActionRequestType } from '../../repositories/types';
import { getPrismaClient } from '../testDb';

import { fixture, integration, expireReportBanLease } from './reportBanRecoveryTestHarness';

jest.mock('../../../apps/web/lib/setupDataAdapter', () => ({ getPostgresPool: jest.fn() }));

integration('shared detection action persistence boundary', () => {
  it('revoked_actor_cannot_start_report_ban', async () => {
    const f = await fixture();
    (f.guild.members.fetch as jest.Mock).mockImplementation(async (value) =>
      (typeof value === 'object' ? value.user : value) === 'moderator'
        ? {
            id: 'moderator',
            permissions: { bitfield: 0n, has: () => false },
            roles: { cache: new Map() },
          }
        : f.member
    );
    await f.worker().processPendingRequests();
    const banCallsAfterRevocation = f.ban.mock.calls.length;
    expect(banCallsAfterRevocation).toBe(0);
    expect(await f.requests.findById(f.request.id)).toMatchObject({
      status: 'failed',
      last_error: 'Detection action denied: permission_denied',
    });
  });

  it('confirmed_ban_recovery_finishes_after_policy_disable', async () => {
    const f = await fixture();
    jest
      .spyOn(f.moderation, 'finalizeObservedBan')
      .mockRejectedValueOnce(new Error('interrupted follow-up'));
    await f.worker().processPendingRequests();
    expect(f.ban).toHaveBeenCalledTimes(1);
    f.config.getServerConfig.mockResolvedValue({
      settings: { moderator_ban_action_enabled: false },
    });
    (f.guild.members.fetch as jest.Mock).mockImplementation(async () => {
      throw { code: 10007 };
    });
    await expireReportBanLease(f);
    await f.worker().processPendingRequests();
    const recovered = await f.requests.findById(f.request.id);
    const recoveredReceipt = (recovered?.result as { observed_ban_result: { status: string } })
      .observed_ban_result;
    const banCallsAcrossRecovery = f.ban.mock.calls.length;
    expect(banCallsAcrossRecovery).toBe(1);
    expect(recoveredReceipt.status).toBe('banned');
    expect(recovered?.actor_id).toBe('moderator');
    expect((await f.actionRepo.getActionHistory('target', 'guild'))[0].admin_id).toBe('moderator');
  });

  it('uncertain_ban_never_reenforces', async () => {
    const f = await fixture();
    f.ban.mockRejectedValue(new Error('transport lost'));
    f.banFetch.mockRejectedValue({ code: 10026 });
    await f.worker().processPendingRequests();
    f.config.getServerConfig.mockResolvedValue({
      settings: { moderator_ban_action_enabled: false },
    });
    await expireReportBanLease(f);
    await f.worker().processPendingRequests();
    const recovered = await f.requests.findById(f.request.id);
    const uncertainReceipt = (recovered?.result as { observed_ban_result: { status: string } })
      .observed_ban_result;
    expect(uncertainReceipt.status).toBe('ban_outcome_unknown');
    expect(f.ban).toHaveBeenCalledTimes(1);
  });

  it('accounting_change_is_guild_bound', async () => {
    const f = await fixture();
    const before = await f.detections.findById(f.detection.id);
    const context = userActionContext({
      userId: 'moderator',
      source: 'web',
      guildId: 'foreign',
      requestId: 'accounting',
    });
    const command = {
      kind: 'ignore_detection_accounting' as const,
      targetUserId: 'target',
      detectionEventId: f.detection.id,
      reason: null,
    };
    f.application.caseConfirmations.recordVerified(context, command);
    // Current actor is authorized in the requested guild, but the detection belongs elsewhere.
    (f.client.guilds.fetch as jest.Mock).mockResolvedValue({ ...f.guild, id: 'foreign' });
    expect(await f.application.detections.execute(context, command)).toEqual({
      kind: 'denied',
      code: 'binding_mismatch',
    });
    const foreignDetectionAccountingUnchanged =
      JSON.stringify(await f.detections.findById(f.detection.id)) === JSON.stringify(before);
    expect(foreignDetectionAccountingUnchanged).toBe(true);
  });
});

integration('shared uncertain-ban operator review', () => {
  it('keeps attempt fencing private and consumes a bound review without reenforcement', async () => {
    const f = await fixture();
    f.ban.mockRejectedValue(new Error('transport lost'));
    f.banFetch.mockRejectedValue({ code: 10026 });
    await f.worker().processPendingRequests();
    const context = userActionContext({
      userId: 'moderator',
      source: 'discord_interaction',
      requestId: 'review-prepare',
    });
    const prepared = await f.application.detections.execute(context, {
      kind: 'prepare_report_ban_review',
      operationId: f.request.id,
    });
    if (prepared.kind !== 'outcome' || prepared.outcome.kind !== 'prepare_report_ban_review')
      throw new Error('Expected review preparation');
    expect(prepared.outcome.reference).not.toHaveProperty('attemptToken');
    const command = {
      kind: 'review_uncertain_report_ban' as const,
      ...prepared.outcome.reference,
      reason: 'Checked current ban and audit trail',
    };
    const reviewContext = { ...context, requestId: 'review-confirm' };
    f.application.caseConfirmations.recordVerified(reviewContext, command);
    expect(await f.application.detections.execute(reviewContext, command)).toEqual({
      kind: 'outcome',
      outcome: { kind: 'review_uncertain_report_ban', succeeded: true },
    });
    const persisted = await f.requests.findById(f.request.id);
    expect(persisted?.result).toMatchObject({
      observed_ban_result: { status: 'ban_reviewed_no_current_ban' },
    });
    expect((await f.reports.findById(f.report.id))?.metadata).not.toHaveProperty(
      'report_ban_operation_id'
    );
    f.application.caseConfirmations.recordVerified(reviewContext, command);
    await expect(f.application.detections.execute(reviewContext, command)).resolves.toEqual({
      kind: 'denied',
      code: 'stale_state',
    });
    expect(f.ban).toHaveBeenCalledTimes(1);
  });
});

integration('shared accounting execution scope', () => {
  const originalGlobalAdmins = process.env.DRASIL_GLOBAL_ADMIN_IDS;

  afterEach(() => {
    if (originalGlobalAdmins === undefined) delete process.env.DRASIL_GLOBAL_ADMIN_IDS;
    else process.env.DRASIL_GLOBAL_ADMIN_IDS = originalGlobalAdmins;
  });

  it.each([
    ModerationActionRequestType.IGNORE_DETECTION_ACCOUNTING,
    ModerationActionRequestType.RESTORE_DETECTION_ACCOUNTING,
  ])(
    'queued %s denies revoked Manage Server even with Moderate Members and writes no audit',
    async (actionType) => {
      const f = await fixture(false);
      await getPrismaClient().moderation_action_requests.delete({ where: { id: f.request.id } });
      if (actionType === ModerationActionRequestType.RESTORE_DETECTION_ACCOUNTING)
        await f.detections.markExcludedFromAccounting(f.detection.id, {
          excluded_from_accounting: true,
        });
      const before = await f.detections.findById(f.detection.id);
      const request = await f.requests.enqueue({
        serverId: 'guild',
        actorId: 'moderator',
        actorSurface: 'web',
        targetUserId: 'target',
        detectionEventId: f.detection.id,
        actionType,
        idempotencyKey: `accounting:${actionType}`,
        metadata: { reason: 'Reviewed' },
      });
      (f.guild.members.fetch as jest.Mock).mockImplementation(async (value) =>
        (typeof value === 'object' ? value.user : value) === 'moderator'
          ? {
              id: 'moderator',
              permissions: { bitfield: 1n << 40n, has: () => false },
              roles: { cache: new Map() },
            }
          : f.member
      );
      await f.worker().processPendingRequests();
      expect(await f.requests.findById(request.id)).toMatchObject({
        status: 'failed',
        last_error: 'Detection action denied: permission_denied',
      });
      expect(await f.detections.findById(f.detection.id)).toEqual(before);
      expect(await getPrismaClient().admin_actions.count()).toBe(0);
    }
  );

  it.each(
    ['ignore-detection', 'restore-detection'].flatMap((subcommand) =>
      ['global', 'not-global', 'foreign', 'global-revoked'].map((scope) => ({ subcommand, scope }))
    )
  )(
    'slash $subcommand preserves accounting scope $scope through real confirmation',
    async ({ subcommand, scope }) => {
      const f = await fixture(false);
      process.env.DRASIL_GLOBAL_ADMIN_IDS =
        scope === 'not-global' ? 'other-admin' : ' other-admin, moderator , ';
      if (scope === 'foreign')
        await getPrismaClient().servers.create({ data: { guild_id: 'foreign' } });
      await getPrismaClient().detection_events.update({
        where: { id: f.detection.id },
        data: { server_id: scope === 'foreign' ? 'foreign' : null },
      });
      if (subcommand === 'restore-detection')
        await f.detections.markExcludedFromAccounting(f.detection.id, {
          excluded_from_accounting: true,
        });
      const before = await f.detections.findById(f.detection.id);
      let permissions = 32n;
      (f.guild.members.fetch as jest.Mock).mockImplementation(async (value) =>
        (typeof value === 'object' ? value.user : value) === 'moderator'
          ? {
              id: 'moderator',
              permissions: { bitfield: permissions, has: () => true },
              roles: { cache: new Map() },
            }
          : f.member
      );
      const handler = new ModerationCommandHandler(
        f.config as never,
        f.security,
        async () => undefined,
        undefined,
        undefined,
        f.application
      );
      const interaction = {
        id: `audit-${scope}-${subcommand}`,
        guild: f.guild,
        guildId: 'guild',
        user: f.moderator,
        memberPermissions: { has: () => true },
        options: {
          getSubcommand: () => subcommand,
          getString: (name: string) => (name === 'detection-id' ? f.detection.id : 'Reviewed'),
        },
        reply: jest.fn(),
        editReply: jest.fn(),
      } as unknown as ChatInputCommandInteraction;
      await handler.handleAuditCommand(interaction);
      const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
      expect(reply.components).toHaveLength(1);
      if (scope === 'global-revoked') permissions = 1n << 40n;
      await handleSlashCommandConfirmationButton({
        id: 'audit-confirm',
        customId: reply.components[0].components[0].toJSON().custom_id,
        guildId: 'guild',
        user: f.moderator,
        reply: jest.fn(),
        update: jest.fn(),
        editReply: interaction.editReply,
      } as unknown as ButtonInteraction);
      const after = await f.detections.findById(f.detection.id);
      if (scope === 'global') {
        expect(after?.metadata?.excluded_from_accounting === true).toBe(
          subcommand === 'ignore-detection'
        );
        expect(await getPrismaClient().admin_actions.findMany()).toMatchObject([
          { server_id: null, admin_id: 'moderator', user_id: 'target' },
        ]);
      } else {
        expect(after).toEqual(before);
        expect(await getPrismaClient().admin_actions.count()).toBe(0);
      }
    }
  );
});
