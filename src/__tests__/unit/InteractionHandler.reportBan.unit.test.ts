import { createBotReportActions } from '../../application/adapters/reports';
import { ChannelType, Client, MessageFlags, ModalSubmitInteraction, User } from 'discord.js';
import {
  grantOnlyBanMembersPermission,
  issueModerationModal,
  buildInteraction,
  buildMember,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

function reportBanRequests() {
  return { enqueue: jest.fn().mockResolvedValue({ id: 'request-1' }) };
}

function reportEvidence() {
  return {
    findById: jest.fn().mockResolvedValue({
      id: 'det-1',
      server_id: 'guild-1',
      user_id: 'user-1',
      metadata: { reportIntakeId: 'report-1' },
    }),
  };
}

function reportState(state: string) {
  return {
    server_id: state === 'foreign' ? 'other-guild' : 'guild-1',
    status: state === 'dismissed' ? 'dismissed' : 'submitted',
    confirmed_target_user_id: state === 'changed' ? 'other-user' : 'user-1',
    metadata: state === 'busy' ? { report_ban_operation_id: 'other-operation' } : {},
  };
}

function reportBanReplies() {
  return {
    deferReply: jest.fn(),
    editReply: jest.fn(),
    reply: jest.fn().mockResolvedValue(undefined),
    followUp: jest.fn(),
    replied: false,
    deferred: false,
  };
}

function expectQueuedReportBan(
  requests: ReturnType<typeof reportBanRequests>,
  interaction: ModalSubmitInteraction,
  reason: string
) {
  expect(requests.enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      actionType: 'ban_observed_detection',
      targetUserId: 'user-1',
      detectionEventId: 'det-1',
      reportIntakeId: 'report-1',
      metadata: { reason, requested_action: 'ban_user' },
    })
  );
  expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect(interaction.editReply).toHaveBeenCalledWith(
    expect.objectContaining({
      content: expect.stringContaining('Ban queued for <@user-1>. Operation:'),
    })
  );
}

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler, enableModeratorBanActions } = setupInteractions();

  it.each(['submitted', 'dismissed', 'foreign', 'changed', 'busy'])(
    'binds queued report bans to the accepted target and rejects %s stale state',
    async (state) => {
      const { securityActionService } = getContext();

      enableModeratorBanActions();
      const requests = reportBanRequests();
      const detections = reportEvidence();
      const reports = {
        findById: jest.fn().mockResolvedValue({
          id: 'report-1',
          ...reportState(state),
        }),
      };
      const handler = createHandler({
        detectionEventsRepository: detections as never,
        actionRequests: requests as never,
        reportIntakes: reports as never,
      });
      const interaction = {
        guildId: 'guild-1',
        user: { id: 'admin-1' },
        fields: { getTextInputValue: () => 'Confirmed spam' },
        ...reportBanReplies(),
      } as unknown as ModalSubmitInteraction;
      grantOnlyBanMembersPermission(interaction);
      const effect = await issueModerationModal(handler, interaction, 'observed_ban');
      expect(effect).toMatch(/will queue the ban/i);
      const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await handler.handleModalSubmit(interaction);
        if (state === 'submitted') {
          expectQueuedReportBan(requests, interaction, 'Confirmed spam');
        } else expect(requests.enqueue).not.toHaveBeenCalled();
        expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledTimes(state === 'submitted' ? 0 : 1);
      } finally {
        errors.mockRestore();
      }
    }
  );

  it.each([
    'submitted',
    'empty-reason',
    'whitespace-reason',
    'dismissed',
    'foreign',
    'changed',
    'busy',
    'channel-changed',
    'unrelated-channel',
  ])('accepts the intake-menu modal by ID and rejects %s stale state', async (state) => {
    const { configService, securityActionService } = getContext();

    enableModeratorBanActions();
    const requests = reportBanRequests();
    const detections = reportEvidence();
    Object.assign(detections, { findByReportIntakeId: detections.findById });
    const reports = {
      findById: jest.fn().mockResolvedValue({
        id: 'report-1',
        thread_id: 'report-thread',
        ...reportState(state),
      }),
    };
    const handler = createHandler({
      detectionEventsRepository: detections as never,
      actionRequests: requests as never,
      reportIntakes: reports as never,
    });
    const originalReport = await reports.findById();
    reports.findById.mockResolvedValueOnce({
      ...originalReport,
      server_id: 'guild-1',
      status: 'submitted',
      confirmed_target_user_id: 'user-1',
      metadata: {},
    });
    const open = buildInteraction('report_intake_admin:b:report-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    Object.assign(open, { channelId: 'report-thread' });
    grantOnlyBanMembersPermission(open);
    await handler.handleButtonInteraction(open);
    const interaction = {
      customId: (open.showModal as jest.Mock).mock.calls[0][0].toJSON().custom_id,
      channelId:
        state === 'channel-changed'
          ? 'old-admin-channel'
          : state === 'unrelated-channel'
            ? 'unrelated-channel'
            : 'report-thread',
      guildId: 'guild-1',
      user: { id: 'admin-1' },
      fields: {
        getTextInputValue: () =>
          state === 'empty-reason' ? '' : state === 'whitespace-reason' ? '   ' : 'Confirmed spam',
      },
      ...reportBanReplies(),
    } as unknown as ModalSubmitInteraction;
    (configService.getAdminChannel as jest.Mock).mockResolvedValue({ id: 'current-admin-channel' });
    grantOnlyBanMembersPermission(interaction);
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await handler.handleModalSubmit(interaction);
      if (['submitted', 'empty-reason', 'whitespace-reason'].includes(state)) {
        expectQueuedReportBan(requests, interaction, state === 'submitted' ? 'Confirmed spam' : '');
      } else expect(requests.enqueue).not.toHaveBeenCalled();
      expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledTimes(
        ['submitted', 'empty-reason', 'whitespace-reason'].includes(state) ? 0 : 1
      );
    } finally {
      errors.mockRestore();
    }
  });

  it.each([
    'submitted',
    'admin-channel',
    'unrelated-channel',
    'changed',
    'dismissed',
    'reporter',
    'foreign',
    'busy',
  ])('opens a report-bound ban confirmation only for an eligible moderator: %s', async (state) => {
    const { client, configService, securityActionService } = getContext();

    enableModeratorBanActions();
    const detections = {
      findByReportIntakeId: jest.fn().mockResolvedValue({
        id: 'det-1',
        server_id: 'guild-1',
        user_id: state === 'changed' ? 'other' : 'user-1',
        metadata: { reportIntakeId: 'report-1' },
      }),
    };
    const reports = {
      findById: jest.fn().mockResolvedValue({
        id: 'report-1',
        server_id: state === 'foreign' ? 'other' : 'guild-1',
        reporter_id: 'reporter-1',
        thread_id: 'channel-1',
        status: state === 'dismissed' ? 'dismissed' : 'submitted',
        confirmed_target_user_id: 'user-1',
        metadata: state === 'busy' ? { report_ban_operation_id: 'operation-1' } : {},
      }),
    };
    const handler = createHandler({
      detectionEventsRepository: detections as never,
      reportIntakes: reports as never,
    });
    const interaction = buildInteraction('report_intake_admin:b:report-1', 'guild-1', {
      id: state === 'reporter' ? 'reporter-1' : 'admin-1',
    } as User);
    Object.assign(client, {
      users: {
        fetch: jest.fn().mockResolvedValue({ id: 'user-1', username: 'Reported member' }),
      },
    });
    (configService.getAdminChannel as jest.Mock).mockResolvedValue({ id: 'admin-channel' });
    Object.assign(interaction, { channelId: state.endsWith('-channel') ? state : 'channel-1' });
    if (state !== 'reporter') grantOnlyBanMembersPermission(interaction);
    await handler.handleButtonInteraction(interaction);
    if (state === 'submitted' || state === 'admin-channel') {
      expect(interaction.showModal).toHaveBeenCalledTimes(1);
      const modal = (interaction.showModal as jest.Mock).mock.calls[0][0].toJSON();
      expect(modal.components[0].content).toContain('Reported member');
      expect(modal.components[0].content).toContain('user-1');
      expect(modal.components[0].content).toContain('guild-1');
      expect(modal.components[0].content).toMatch(/will queue the ban/i);
    } else expect(interaction.showModal).not.toHaveBeenCalled();
    expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
  });

  it.each([false, true, 'detection-changed', 'replayed'])(
    'runs the admin notification menu through modal submission (channel changed: %s)',
    async (changed) => {
      const { configService, client, securityActionService } = getContext();

      enableModeratorBanActions();
      const report = {
        id: 'report-1',
        server_id: 'guild-1',
        thread_id: 'report-thread',
        status: 'submitted',
        confirmed_target_user_id: 'user-1',
        metadata: {},
      };
      const reports = { findById: jest.fn().mockResolvedValue(report) };
      const reportService = { findIntakeById: reports.findById };
      const detection = {
        id: 'det-1',
        server_id: 'guild-1',
        user_id: 'user-1',
        metadata: { reportIntakeId: report.id },
      };
      const detections = {
        findById: jest.fn().mockResolvedValue(detection),
        findByReportIntakeId: jest.fn().mockResolvedValue(detection),
      };
      const requests = reportBanRequests();
      const adminChannel = { id: 'admin-channel', send: jest.fn().mockResolvedValue(undefined) };
      (configService.getAdminChannel as jest.Mock).mockResolvedValue(adminChannel);
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        id: 'guild-1',
        roles: { fetch: jest.fn().mockResolvedValue(undefined) },
        members: {
          fetch: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
          fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
        },
      });
      Object.assign(client, {
        users: {
          fetch: jest.fn().mockResolvedValue({ id: 'user-1', username: 'Reported member' }),
        },
        channels: { fetch: jest.fn().mockResolvedValue(null) },
      });
      const handler = createHandler({
        reportIntakeService: reportService as never,
        detectionEventsRepository: detections as never,
        actionRequests: requests as never,
        reportIntakes: reports as never,
      });
      const reporter = buildMember('guild-1', 'reporter');
      const reportActions = createBotReportActions(
        {
          client: {
            guilds: { fetch: async () => ({ members: { fetch: async () => reporter } }) },
            channels: {
              fetch: async () => ({
                id: 'intake-channel',
                guildId: 'guild-1',
                type: ChannelType.GuildText,
              }),
            },
          } as unknown as Client,
          configService,
          securityActionService,
          reportIntakeService: {
            findOpenIntakeForReporter: async () => null,
            openIntakeFromThread: async () => ({ ...report, reporter_id: 'reporter' }),
          } as never,
          threadManager: {
            createReportIntakeThread: async () => ({
              id: 'report-thread',
              guildId: 'guild-1',
              url: 'https://example.test/thread',
            }),
            activateReportIntakeThread: async () => true,
          } as never,
        },
        {
          loadFresh: async (guildId, userId) => ({
            guildId,
            userId,
            present: true,
            owner: false,
            permissions: '0',
            roleIds: [],
          }),
        }
      );
      await reportActions.execute(
        {
          guildId: 'guild-1',
          requestId: 'start-report',
          source: 'discord_interaction',
          actor: { kind: 'user', userId: 'reporter' },
        },
        { kind: 'start_report_intake', channelId: 'intake-channel' }
      );
      const notification = adminChannel.send.mock.calls[0][0];
      const menu = buildInteraction(
        notification.components[0].toJSON().components[0].custom_id,
        'guild-1',
        { id: 'admin-1' } as User
      );
      Object.assign(menu, { channelId: adminChannel.id });
      grantOnlyBanMembersPermission(menu);
      await handler.handleButtonInteraction(menu);
      const ban = (menu.editReply as jest.Mock).mock.calls[0][0].components[0].toJSON()
        .components[1];
      expect(ban).toMatchObject({ label: 'Ban', disabled: false });
      const click = buildInteraction(ban.custom_id, 'guild-1', menu.user);
      Object.assign(click, { channelId: adminChannel.id });
      grantOnlyBanMembersPermission(click);
      await handler.handleButtonInteraction(click);
      const modal = (click.showModal as jest.Mock).mock.calls[0][0].toJSON();
      if (changed === true)
        (configService.getAdminChannel as jest.Mock).mockResolvedValue({ id: 'new-admin-channel' });
      if (changed === 'detection-changed')
        detections.findByReportIntakeId.mockResolvedValue({
          ...detection,
          id: 'replacement-detection',
        });
      const submit = {
        customId: modal.custom_id,
        guildId: 'guild-1',
        channelId: adminChannel.id,
        user: menu.user,
        fields: { getTextInputValue: () => 'Reviewed report evidence' },
        deferReply: jest.fn(),
        editReply: jest.fn(),
        reply: jest.fn(),
        followUp: jest.fn(),
        replied: false,
        deferred: false,
      } as unknown as ModalSubmitInteraction;
      grantOnlyBanMembersPermission(submit);
      await handler.handleModalSubmit(submit);
      if (changed === 'replayed') await handler.handleModalSubmit(submit);
      expect(requests.enqueue).toHaveBeenCalledTimes(
        changed === true || changed === 'detection-changed' ? 0 : 1
      );
    }
  );
});
