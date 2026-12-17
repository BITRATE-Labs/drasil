import { ReportThreadCloseError } from '../../application/adapters/reports';

import { handleSlashCommandConfirmationButton } from '../../utils/slashCommandConfirmations';
import { prepareReportClient } from './reportApplicationTestHarness';
import { ChannelType, MessageFlags, User } from 'discord.js';
import { ReportIntakeStatus } from '../../repositories/types';
import {
  buildReportIntakeAdminActionsCustomId,
  buildReportIntakeReviewCustomId,
  buildReportIntakeAdminCloseCustomId,
  buildReportIntakeAdminConfirmCloseCustomId,
  buildReportIntakeThreadCloseCustomId,
  buildReportIntakeAdminActionCustomId,
} from '../../utils/reportIntakeAdminActions';
import {
  buildMember,
  createReportIntakeService,
  buildStaffReviewIntake,
  buildInteraction,
  buildModalInteraction,
  buildReportIntake,
  setupReportInteractions,
  mockReportModerator,
} from './reportInteractionHandlerTestHarness';

function adminThread() {
  return {
    id: 'report-thread-1',
    isThread: jest.fn().mockReturnValue(true),
    send: jest.fn().mockResolvedValue(undefined),
  };
}

function expectDeferredLookup(
  interaction: ReturnType<typeof buildInteraction>,
  reportIntakeService: ReturnType<typeof createReportIntakeService>
) {
  expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
    reportIntakeService.findIntakeById.mock.invocationCallOrder[0]
  );
}

describe('ReportInteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupReportInteractions();

  function attachReportThread(
    interaction: ReturnType<typeof buildInteraction>,
    thread: ReturnType<typeof adminThread> = adminThread()
  ) {
    const { client } = getContext();
    (interaction as any).channel = thread;
    (interaction as any).channelId = 'report-thread-1';
    prepareReportClient(client, interaction);
  }

  it('offers distinct target confirmation and review resolution on the current staff artifact', async () => {
    const { client, configService } = getContext();

    const member = { ...buildMember('guild-1', 'staff-1'), permissions: { has: () => true } };
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      roles: { fetch: jest.fn() },
      members: { fetch: jest.fn().mockResolvedValue(member) },
    });
    const service = createReportIntakeService();
    service.findIntakeById.mockResolvedValue(buildStaffReviewIntake());
    configService.getAdminChannel.mockResolvedValue({ id: 'channel-1' } as never);
    const handler = createHandler(service);
    const interaction = buildInteraction(
      buildReportIntakeAdminActionsCustomId('intake-1'),
      'guild-1',
      { id: 'staff-1' } as User
    );
    prepareReportClient(client, interaction);
    await handler.handleReportIntakeAdminAction(interaction, interaction.customId);
    const reply = (interaction.editReply as jest.Mock).mock.calls[0][0];
    const labels = reply.components.flatMap((row: { components: { data: { label: string } }[] }) =>
      row.components.map((button) => button.data.label)
    );
    expect(labels).toContain('Confirm target');
    expect(labels).toContain('Resolve review');
    expect(labels).toContain('Close Report');
  });

  it.each(['allowed', 'revoked role', 'changed evidence', 'left server', 'foreign guild'])(
    'rechecks manual target confirmation after the modal: %s',
    async (scenario) => {
      const { client } = getContext();

      const targetId = '123456789012345678';
      let staff = true;
      let targetPresent = true;
      const staffMember = {
        ...buildMember('guild-1', 'staff-1'),
        permissions: { has: () => staff },
        roles: { cache: new Map() },
      };
      const target = buildMember('guild-1', targetId);
      const fetchMember = jest.fn(async (input: string | { user: string }) => {
        const user = typeof input === 'string' ? input : input.user;
        return user === 'staff-1'
          ? staffMember
          : user === targetId && targetPresent
            ? target
            : null;
      });
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        id: 'guild-1',
        roles: { fetch: jest.fn() },
        members: { fetch: fetchMember },
      });
      const service = createReportIntakeService();
      const intake = buildStaffReviewIntake();
      service.findIntakeById.mockResolvedValue(intake);
      service.confirmCandidate.mockResolvedValue({
        confirmed: true,
        message: 'Confirmed',
        reporterId: intake.reporter_id,
        reason: 'Synthetic evidence',
      });
      const handler = createHandler(service);
      const modal = buildModalInteraction(
        buildReportIntakeReviewCustomId('select_target', intake.id, 2, 'prompt-1'),
        scenario === 'foreign guild' ? 'other-guild' : 'guild-1',
        { id: 'staff-1' } as User,
        () => targetId
      );
      Object.assign(modal, { channelId: 'channel-1', deferred: true });
      prepareReportClient(client, modal);
      await handler.handleReportIntakeReviewModal(modal);
      expect(service.confirmCandidate).not.toHaveBeenCalled();
      if (scenario === 'foreign guild') {
        expect(modal.editReply).toHaveBeenCalledWith({
          content: 'Use the latest moderator review message.',
        });
        return;
      }
      const preview = (modal.editReply as jest.Mock).mock.calls[0][0];
      expect(preview.content).toContain(targetId);
      const customId = preview.components[0].components[0].data.custom_id;
      if (scenario === 'revoked role') staff = false;
      if (scenario === 'changed evidence') intake.evidence_revision = 3;
      if (scenario === 'left server') targetPresent = false;
      const button = buildInteraction(customId, 'guild-1', { id: 'staff-1' } as User);
      Object.assign(button, { id: 'confirm-manual' });
      await handleSlashCommandConfirmationButton(button);
      expect(service.confirmCandidate).toHaveBeenCalledTimes(scenario === 'allowed' ? 1 : 0);
      if (scenario === 'allowed')
        expect(service.confirmCandidate).toHaveBeenCalledWith(
          expect.objectContaining({
            targetUserId: targetId,
            confirmedByStaff: true,
            expectedEvidenceRevision: 2,
            promptMessageId: 'prompt-1',
          })
        );
      expect(fetchMember).toHaveBeenCalledWith(targetId);
    }
  );

  it('shows the report intake admin menu to staff from the report thread button', async () => {
    const { client } = getContext();

    mockReportModerator(client);
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.findIntakeById.mockResolvedValue(
      buildReportIntake({ confirmed_target_user_id: 'user-1' })
    );
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction(
      buildReportIntakeAdminActionsCustomId('intake-1'),
      'guild-1',
      {
        id: 'staff-1',
      } as User
    );
    const thread = adminThread();
    attachReportThread(interaction, thread);

    await handler.handleReportIntakeAdminAction(interaction, interaction.customId);

    expectDeferredLookup(interaction, reportIntakeService);
    expect(reportIntakeService.findIntakeById).toHaveBeenCalledWith('intake-1');
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Reporter: <@reporter-1>'),
        allowedMentions: { parse: [] },
      })
    );
    expect(interaction.reply).not.toHaveBeenCalled();
    const reply = (interaction.editReply as jest.Mock).mock.calls[0][0];
    const button = reply.components[0].toJSON().components[0];
    expect(button).toMatchObject({
      custom_id: buildReportIntakeAdminCloseCustomId('intake-1'),
      label: 'Close Report',
    });
  });

  it.each(['submitted', 'unconfirmed', 'handled', 'busy', 'permission', 'disabled-policy'])(
    'renders the intake Ban control with availability explained: %s',
    async (state) => {
      const { client, configService } = getContext();

      const member = buildMember('guild-1', 'moderator-1');
      Object.assign(member, { permissions: { has: () => true } });
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        id: 'guild-1',
        members: { fetch: jest.fn().mockResolvedValue(member) },
      });
      const service = createReportIntakeService();
      service.findIntakeById.mockResolvedValue(
        buildReportIntake({
          thread_id: 'channel-1',
          status: state === 'handled' ? ReportIntakeStatus.ACTIONED : ReportIntakeStatus.SUBMITTED,
          confirmed_target_user_id: state === 'unconfirmed' ? null : 'user-1',
          metadata: state === 'busy' ? { report_ban_operation_id: 'operation-1' } : {},
        })
      );
      if (state === 'disabled-policy')
        configService.getServerConfig.mockResolvedValue({
          settings: { moderator_ban_action_enabled: false },
        } as never);
      const handler = createHandler(service, async () => {});
      const interaction = buildInteraction('report_intake_admin:m:intake-1', 'guild-1', {
        id: 'moderator-1',
      } as User);
      Object.assign(interaction, { memberPermissions: { has: () => state !== 'permission' } });
      prepareReportClient(client, interaction);
      await handler.handleReportIntakeAdminAction(interaction, interaction.customId);
      const reply = (interaction.editReply as jest.Mock).mock.calls[0][0];
      expect(reply.components[0].toJSON().components[1]).toMatchObject({
        label: 'Ban',
        custom_id: 'report_intake_admin:b:intake-1',
        disabled: state !== 'submitted',
      });
      if (state !== 'submitted') expect(reply.content).toContain('Ban unavailable:');
      expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    }
  );

  it('denies report intake admin actions for non-staff members', async () => {
    const { client } = getContext();

    const viewerMember = buildMember('guild-1', 'viewer-1');
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      members: { fetch: jest.fn().mockResolvedValue(viewerMember) },
    });
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.findIntakeById.mockResolvedValue(buildReportIntake());
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction(
      buildReportIntakeAdminActionsCustomId('intake-1'),
      'guild-1',
      {
        id: 'viewer-1',
      } as User
    );
    attachReportThread(interaction);

    await handler.handleReportIntakeAdminAction(interaction, interaction.customId);

    expectDeferredLookup(interaction, reportIntakeService);
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'You need moderation permissions to use report admin actions.',
      })
    );
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it('shows the report intake admin menu from the admin notification button', async () => {
    const { client, configService } = getContext();

    mockReportModerator(client);
    const reportThread = adminThread();
    (client as any).channels = {
      fetch: jest.fn().mockResolvedValue(reportThread),
    };
    configService.getAdminChannel.mockResolvedValue({ id: 'admin-channel-1' } as any);
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.findIntakeById.mockResolvedValue(buildReportIntake());
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction(
      buildReportIntakeAdminActionsCustomId('intake-1'),
      'guild-1',
      {
        id: 'staff-1',
      } as User
    );
    (interaction as any).channel = { id: 'admin-channel-1', type: ChannelType.GuildText };
    (interaction as any).channelId = 'admin-channel-1';

    prepareReportClient(client, interaction);

    await handler.handleReportIntakeAdminAction(interaction, interaction.customId);

    expectDeferredLookup(interaction, reportIntakeService);
    expect((client as any).channels.fetch).toHaveBeenCalledWith('report-thread-1');
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Admin actions for report intake `intake-1`.'),
      })
    );
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it('closes a report intake from the admin action confirmation', async () => {
    const { client } = getContext();

    mockReportModerator(client);
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.findIntakeById.mockResolvedValue(buildReportIntake());
    reportIntakeService.closeIntakeForThread.mockResolvedValue({
      closed: true,
      message: 'Report cancelled. No report was submitted.',
      shouldArchiveThread: true,
    });
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction(
      buildReportIntakeAdminConfirmCloseCustomId('intake-1'),
      'guild-1',
      { id: 'staff-1' } as User
    );
    const thread = {
      ...adminThread(),
      archived: false,
      setArchived: jest.fn().mockResolvedValue(undefined),
    };
    attachReportThread(interaction, thread);

    await handler.handleReportIntakeAdminAction(interaction, interaction.customId);

    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect((interaction.deferUpdate as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      reportIntakeService.findIntakeById.mock.invocationCallOrder[0]
    );
    expect((interaction.deferUpdate as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      reportIntakeService.closeIntakeForThread.mock.invocationCallOrder[0]
    );
    expect(reportIntakeService.closeIntakeForThread).toHaveBeenCalledWith({
      threadId: 'report-thread-1',
      closedById: 'staff-1',
      closedByStaff: true,
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Report cancelled. No report was submitted.',
      components: [],
      allowedMentions: { parse: [] },
    });
    expect(interaction.update).not.toHaveBeenCalled();
    expect(thread.send).toHaveBeenCalledWith({
      content: 'Report cancelled. No report was submitted.',
      allowedMentions: { parse: [] },
    });
    expect(thread.setArchived).toHaveBeenCalledWith(true, 'Report intake closed');
  });

  describe('intake thread Close Report button', () => {
    // Mirrors ReportIntakeService.closeIntakeForThread so the handler is tested against the real
    // reporter-or-staff rule rather than a mock that always closes.
    const closeLikeService = () =>
      jest.fn(
        async ({ closedById, closedByStaff }: { closedById: string; closedByStaff?: boolean }) =>
          closedById === 'reporter-1' || closedByStaff === true
            ? {
                closed: true,
                message: 'Report cancelled. No report was submitted.',
                shouldArchiveThread: true,
              }
            : { closed: false, message: 'Only the reporter or a moderator can close this report.' }
      );

    const buildThreadCloseInteraction = (userId: string) => {
      const thread = {
        ...adminThread(),
        archived: false,
        setArchived: jest.fn().mockResolvedValue(undefined),
      };
      const interaction = buildInteraction(
        buildReportIntakeThreadCloseCustomId('intake-1'),
        'guild-1',
        { id: userId } as User
      );
      (interaction as any).channel = thread;
      (interaction as any).channelId = 'report-thread-1';
      (interaction as any).message = { edit: jest.fn().mockResolvedValue(undefined) };
      return { interaction, thread };
    };

    it('keeps the thread open when the confirmation outlives presentation metadata', async () => {
      const { client } = getContext();

      const service = createReportIntakeService();
      service.findIntakeById.mockResolvedValue(buildReportIntake());
      const { interaction, thread } = buildThreadCloseInteraction('reporter-1');
      prepareReportClient(client, interaction);
      await createHandler(service).handleReportIntakeAdminAction(
        interaction,
        buildReportIntakeAdminActionCustomId('thread_keep_open', 'intake-1')
      );
      expect(service.closeIntakeForThread).not.toHaveBeenCalled();
      expect(thread.setArchived).not.toHaveBeenCalled();
    });

    it('shows the specific private error when initial thread closure fails', async () => {
      const { client } = getContext();

      const service = createReportIntakeService();
      service.findIntakeById.mockResolvedValue(buildReportIntake());
      service.closeIntakeForThread.mockRejectedValue(new ReportThreadCloseError());
      const { interaction } = buildThreadCloseInteraction('reporter-1');
      prepareReportClient(client, interaction);
      await createHandler(service).handleReportIntakeAdminAction(interaction, interaction.customId);
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: "Couldn't close the thread. Try again." })
      );
    });

    it('asks before closing a card-based report', async () => {
      const { client } = getContext();

      const service = createReportIntakeService();
      service.findIntakeById.mockResolvedValue(
        buildReportIntake({
          metadata: { reporter_presentation: { openingMessageId: 'opening', nextDueAt: null } },
        })
      );
      const { interaction, thread } = buildThreadCloseInteraction('reporter-1');
      prepareReportClient(client, interaction);
      await createHandler(service).handleReportIntakeAdminAction(interaction, interaction.customId);
      expect(service.closeIntakeForThread).not.toHaveBeenCalled();
      expect(thread.setArchived).not.toHaveBeenCalled();
      expect(JSON.stringify((interaction.editReply as jest.Mock).mock.calls)).toContain(
        'Close this report?'
      );
    });

    it.each([
      'Report cancelled. No report was submitted.',
      'The selected person remains recorded for moderator review.',
      'Report submitted.',
    ])('preserves %s when archive fails', async (message) => {
      const { client } = getContext();

      const service = createReportIntakeService();
      service.findIntakeById.mockResolvedValue(buildReportIntake());
      service.closeIntakeForThread.mockResolvedValue({
        closed: true,
        shouldArchiveThread: true,
        message,
      });
      const { interaction, thread } = buildThreadCloseInteraction('reporter-1');
      thread.setArchived.mockRejectedValueOnce(new Error('archive denied'));
      prepareReportClient(client, interaction);
      await createHandler(service).handleReportIntakeAdminAction(interaction, interaction.customId);
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: `${message}\nDrasil couldn't archive this thread.` })
      );
      expect(thread.send).toHaveBeenCalledWith(expect.objectContaining({ content: message }));
      expect(
        (interaction.editReply as jest.Mock).mock.calls.some(
          ([payload]) => payload.content === 'Report intake closed.'
        )
      ).toBe(false);
    });

    it('does not close the report when the clicker is neither the reporter nor staff', async () => {
      const { client } = getContext();

      const reportIntakeService = createReportIntakeService();
      reportIntakeService.findIntakeById.mockResolvedValue(buildReportIntake());
      reportIntakeService.closeIntakeForThread = closeLikeService() as any;
      const handler = createHandler(reportIntakeService);
      const { interaction, thread } = buildThreadCloseInteraction('bystander-1');

      prepareReportClient(client, interaction);

      await handler.handleReportIntakeAdminAction(interaction, interaction.customId);

      expect(reportIntakeService.closeIntakeForThread).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: 'Only the reporter or a moderator can close this report.',
        })
      );
      expect(thread.send).not.toHaveBeenCalled();
      expect(thread.setArchived).not.toHaveBeenCalled();
      expect((interaction.message as any).edit).not.toHaveBeenCalled();
    });

    it('lets the reporter close their own intake and retires the button', async () => {
      const { client } = getContext();

      const reportIntakeService = createReportIntakeService();
      reportIntakeService.findIntakeById.mockResolvedValue(buildReportIntake());
      reportIntakeService.closeIntakeForThread = closeLikeService() as any;
      const handler = createHandler(reportIntakeService);
      const { interaction, thread } = buildThreadCloseInteraction('reporter-1');

      prepareReportClient(client, interaction);

      await handler.handleReportIntakeAdminAction(interaction, interaction.customId);

      expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      expect(reportIntakeService.closeIntakeForThread).toHaveBeenCalledWith({
        threadId: 'report-thread-1',
        closedById: 'reporter-1',
        closedByStaff: false,
      });
      expect(thread.send).toHaveBeenCalledWith({
        content: 'Report cancelled. No report was submitted.',
        allowedMentions: { parse: [] },
      });
      expect(thread.setArchived).toHaveBeenCalledWith(true, 'Report intake closed');
      expect((interaction.message as any).edit).toHaveBeenCalledWith({ components: [] });
    });

    it('handles a click on an already-closed report without erroring', async () => {
      const { client } = getContext();

      const reportIntakeService = createReportIntakeService();
      reportIntakeService.findIntakeById.mockResolvedValue(
        buildReportIntake({ status: ReportIntakeStatus.CLOSED_BY_REPORTER })
      );
      reportIntakeService.closeIntakeForThread.mockResolvedValue({
        closed: true,
        message: 'This report is closed.',
        shouldArchiveThread: true,
      });
      const handler = createHandler(reportIntakeService);
      const { interaction, thread } = buildThreadCloseInteraction('reporter-1');

      prepareReportClient(client, interaction);

      await handler.handleReportIntakeAdminAction(interaction, interaction.customId);

      expect(reportIntakeService.closeIntakeForThread).toHaveBeenCalledTimes(1);
      expect(thread.send).toHaveBeenCalledWith({
        content: 'This report is closed.',
        allowedMentions: { parse: [] },
      });
      expect((interaction.message as any).edit).toHaveBeenCalledWith({ components: [] });
    });
  });

  it.each(['unselected', 'selected', 'submitted'])(
    'close confirmation describes the %s report without promising an archive',
    async (state) => {
      const { client } = getContext();

      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        members: {
          fetch: jest.fn().mockResolvedValue({ id: 'staff-1', permissions: { has: () => true } }),
        },
      });
      const service = createReportIntakeService();
      service.findIntakeById.mockResolvedValue(
        buildReportIntake({
          status:
            state === 'submitted'
              ? ReportIntakeStatus.SUBMITTED
              : ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
          confirmed_target_user_id: state === 'unselected' ? null : 'user-1',
        })
      );
      const interaction = buildInteraction(
        buildReportIntakeAdminCloseCustomId('intake-1'),
        'guild-1',
        { id: 'staff-1' } as User
      );
      Object.assign(interaction, {
        channelId: 'report-thread-1',
        channel: {
          id: 'report-thread-1',
          isThread: () => true,
          send: jest.fn().mockResolvedValue(undefined),
        },
      });
      prepareReportClient(client, interaction);
      await createHandler(service).handleReportIntakeAdminAction(interaction, interaction.customId);
      const calls = [
        ...(interaction.update as jest.Mock).mock.calls,
        ...(interaction.editReply as jest.Mock).mock.calls,
      ];
      const payload = calls.find(([value]) =>
        value.content.startsWith('Close this report thread?')
      )?.[0];
      expect(payload).toBeDefined();
      const consequence =
        state === 'unselected'
          ? 'No report has been submitted.'
          : state === 'submitted'
            ? 'The submitted report will remain recorded.'
            : 'The selected person and saved evidence will remain recorded.';
      expect(payload.content).toBe(`Close this report thread? ${consequence}`);
      expect(
        payload.components[0].toJSON().components.map((button: { label: string }) => button.label)
      ).toEqual(['Close report', 'Keep open']);
    }
  );
});
