import { prepareReportClient } from './reportApplicationTestHarness';
import { ButtonInteraction, GuildMember, User } from 'discord.js';
import { ReportIntakeStatus } from '../../repositories/types';
import {
  createReportIntakeService,
  buildReportIntake,
  buildInteraction,
  buildMember,
  setupReportInteractions,
  mockReportModerator,
} from './reportInteractionHandlerTestHarness';

describe('ReportInteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupReportInteractions();

  function expectNoConfirmation(reportIntakeService: ReturnType<typeof createReportIntakeService>) {
    const { securityActionService } = getContext();
    expect(reportIntakeService.confirmCandidate).not.toHaveBeenCalled();
    expect(securityActionService.handleConfirmedReportIntake).not.toHaveBeenCalled();
    expect(reportIntakeService.markSubmitted).not.toHaveBeenCalled();
  }

  it('rejects an older token when the same confirmation message is reused', async () => {
    const service = createReportIntakeService();
    service.findIntakeById.mockResolvedValue(
      buildReportIntake({
        status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
        thread_id: 'thread-1',
        metadata: {
          last_confirmation_prompt_message_id: 'prompt-1',
          last_confirmation_prompt_token: 'current',
          last_confirmation_prompt_candidate_ids: ['user-1'],
          reporter_presentation: { followupMessageId: 'prompt-1', nextDueAt: null },
        },
      })
    );
    const interaction = buildInteraction('report_intake_confirm:intake-1:user-1:old', 'guild-1', {
      id: 'reporter-1',
    } as User);
    await createHandler(service).handleReportIntakeConfirm(interaction, interaction.customId);
    expect(service.confirmCandidate).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Use the latest confirmation message in this thread.',
    });
  });

  it.each(['submitted', 'status failure', 'rejected'])(
    'keeps a private %s acknowledgement for shared cards',
    async (outcome) => {
      const { client } = getContext();

      const service = createReportIntakeService();
      const intake = buildReportIntake({
        status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
        thread_id: 'thread-1',
      });
      intake.metadata = {
        ...(intake.metadata as object),
        reporter_presentation: { followupMessageId: 'prompt-1', nextDueAt: null },
      };
      service.findIntakeById.mockResolvedValue(intake);
      service.confirmCandidate.mockResolvedValue({
        confirmed: true,
        message: 'confirmed',
        reason: 'reported reason',
      });
      service.markSubmitted.mockResolvedValue(outcome !== 'status failure');
      service.refreshPresentation = jest.fn().mockRejectedValue(new Error('Card edit unavailable'));
      service.rejectCandidates.mockResolvedValue({ rejected: true, message: 'Answer saved.' });
      const customId =
        outcome === 'rejected'
          ? 'report_intake_reject:intake-1:prompt-token'
          : 'report_intake_confirm:intake-1:user-1:prompt-token';
      const interaction = buildInteraction(customId, 'guild-1', { id: 'reporter-1' } as User);
      const deleteReply = jest.fn().mockRejectedValue(new Error('Cannot delete reply'));
      Object.assign(interaction, { deleteReply });
      prepareReportClient(client, interaction);
      await createHandler(service).handleReportIntakeConfirm(interaction, customId);
      expect(deleteReply).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith({
        content:
          outcome === 'rejected'
            ? 'Answer saved.'
            : outcome === 'status failure'
              ? "Report submitted. Drasil couldn't record its final status. Please ask a moderator to review this thread."
              : 'Report submitted.',
      });
    }
  );

  it('authorized stale legacy click reports submission before looking up a departed target and retires its controls', async () => {
    const { client, threadManager } = getContext();

    const service = createReportIntakeService();
    service.findIntakeById.mockResolvedValue(
      buildReportIntake({
        status: ReportIntakeStatus.SUBMITTED,
        thread_id: 'thread-1',
        confirmed_target_user_id: 'user-1',
      })
    );
    const fetch = jest.fn().mockRejectedValue(new Error('target departed'));
    (client.guilds.fetch as jest.Mock).mockResolvedValue({ members: { fetch } });
    const interaction = buildInteraction('report_intake_confirm:intake-1:user-1', 'guild-1', {
      id: 'reporter-1',
    } as User);
    prepareReportClient(client, interaction);
    await createHandler(service).handleReportIntakeConfirm(interaction, interaction.customId);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'This report has already been submitted.',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(service.confirmCandidate).not.toHaveBeenCalled();
    expect(threadManager.retireReportConfirmationPrompts).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'intake-1' }),
      ['prompt-1']
    );
  });

  it.each(
    ['confirm', 'reject'].flatMap((action) =>
      ['guild', 'thread', 'author', 'actor', 'disabled'].map((scope) => [action, scope])
    )
  )(
    'rejects copied %s control with wrong %s without mutation or cleanup',
    async (action, scope) => {
      const { client, threadManager } = getContext();

      const service = createReportIntakeService();
      const interaction = buildInteraction(
        `report_intake_${action}:intake-1:${action === 'confirm' ? 'user-1' : 'token'}`,
        scope === 'guild' ? 'guild-2' : 'guild-1',
        { id: scope === 'actor' ? 'unauthorized-1' : 'reporter-1' } as User
      );
      if (scope === 'thread') Object.assign(interaction, { channelId: 'other-thread' });
      if (scope === 'author')
        Object.assign(interaction, { message: { id: 'prompt-1', author: { id: 'another-bot' } } });
      if (scope === 'disabled')
        Object.assign(interaction, {
          message: {
            id: 'prompt-1',
            author: { id: 'bot-1' },
            components: [
              {
                type: 1,
                components: [{ type: 2, customId: interaction.customId, disabled: true }],
              },
            ],
          },
        });
      prepareReportClient(client, interaction);
      await createHandler(service).handleReportIntakeConfirm(interaction, interaction.customId);
      expect(service.confirmCandidate).not.toHaveBeenCalled();
      expect(service.rejectCandidates).not.toHaveBeenCalled();
      expect(service.markSubmitted).not.toHaveBeenCalled();
      expect(threadManager.retireReportConfirmationPrompts).not.toHaveBeenCalled();
    }
  );

  it.each([
    'ephemeral receipt',
    'thread receipt',
    'controls',
    'archive',
    'state false',
    'state exception',
  ])('keeps routing success when a later %s fails', async (failure) => {
    const { threadManager, client, securityActionService } = getContext();

    const service = createReportIntakeService();
    service.confirmCandidate.mockResolvedValue({
      confirmed: true,
      message: 'confirmed',
      reason: 'reported reason',
    });
    if (failure === 'state false') service.markSubmitted.mockResolvedValue(false);
    if (failure === 'state exception')
      service.markSubmitted.mockRejectedValue(new Error('state failed'));
    const interaction = buildInteraction('report_intake_confirm:intake-1:user-1', 'guild-1', {
      id: 'reporter-1',
    } as User);
    const thread = {
      id: 'thread-1',
      isThread: () => true,
      send: jest.fn().mockResolvedValue(undefined),
      setArchived: jest.fn().mockResolvedValue(undefined),
    };
    Object.assign(interaction, { channel: thread });
    if (failure === 'ephemeral receipt')
      (interaction.editReply as jest.Mock).mockRejectedValueOnce(new Error('reply failed'));
    if (failure === 'thread receipt') thread.send.mockRejectedValueOnce(new Error('send failed'));
    if (failure === 'controls')
      threadManager.retireReportConfirmationPrompts.mockRejectedValueOnce(new Error('edit failed'));
    if (failure === 'archive')
      thread.setArchived.mockRejectedValueOnce(new Error('archive failed'));
    prepareReportClient(client, interaction);
    await createHandler(service).handleReportIntakeConfirm(interaction, interaction.customId);
    expect(securityActionService.handleConfirmedReportIntake).toHaveBeenCalledTimes(1);
    expect(service.markSubmitted).toHaveBeenCalledTimes(1);
    const replies = (interaction.editReply as jest.Mock).mock.calls.map(
      ([payload]) => payload.content
    );
    expect(
      replies.some((text: string) =>
        /couldn't finish submitting|An error occurred|try again/i.test(text)
      )
    ).toBe(false);
    if (failure.startsWith('state')) {
      expect(replies).toContain(
        "Report submitted. Drasil couldn't record its final status. Please ask a moderator to review this thread."
      );
      expect(thread.setArchived).not.toHaveBeenCalled();
    } else {
      expect(thread.setArchived).toHaveBeenCalledTimes(1);
      expect(threadManager.retireReportConfirmationPrompts).toHaveBeenCalled();
    }
  });

  it('an exception while confirming may have reserved selection and does not invite a retry', async () => {
    const { client, securityActionService } = getContext();

    const service = createReportIntakeService();
    service.confirmCandidate.mockRejectedValueOnce(
      new Error('confirmation evidence failed after reservation')
    );
    const interaction = buildInteraction('report_intake_confirm:intake-1:user-1', 'guild-1', {
      id: 'reporter-1',
    } as User);
    prepareReportClient(client, interaction);
    await createHandler(service).handleReportIntakeConfirm(interaction, interaction.customId);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        "Drasil couldn't finish submitting this report. Please ask a moderator to review this thread.",
    });
    expect(securityActionService.handleConfirmedReportIntake).not.toHaveBeenCalled();
  });

  it('markSubmitted failure retains successful routing and blocks the next submission', async () => {
    const { client, securityActionService } = getContext();

    const service = createReportIntakeService();
    service.confirmCandidate.mockImplementationOnce(async () => {
      service.findIntakeById.mockResolvedValue(
        buildReportIntake({
          thread_id: 'thread-1',
          status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
          confirmed_target_user_id: 'user-1',
        })
      );
      return { confirmed: true, message: 'confirmed', reason: 'reported' };
    });
    service.markSubmitted.mockResolvedValue(false);
    const handler = createHandler(service);
    for (let attempt = 0; attempt < 2; attempt++) {
      const interaction = buildInteraction('report_intake_confirm:intake-1:user-1', 'guild-1', {
        id: 'reporter-1',
      } as User);
      prepareReportClient(client, interaction);
      await handler.handleReportIntakeConfirm(interaction, interaction.customId);
    }
    expect(securityActionService.handleConfirmedReportIntake).toHaveBeenCalledTimes(1);
    expect(service.confirmCandidate).toHaveBeenCalledTimes(1);
  });

  it('submits a confirmed report intake target through the user report workflow', async () => {
    const { client, securityActionService } = getContext();

    const reportIntakeService = createReportIntakeService();
    reportIntakeService.confirmCandidate.mockResolvedValue({
      confirmed: true,
      message: 'confirmed',
      reason: 'Report intake target confirmed by reporter.',
      attachments: [
        {
          id: 'attachment-1',
          url: 'https://cdn.discordapp.com/screenshot.png',
          contentType: 'image/png',
          size: 1234,
        },
      ],
    });
    const targetMember = buildMember('guild-1', 'user-1');
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: { fetch: jest.fn().mockResolvedValue(targetMember) },
    });
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction('report_intake_confirm:intake-1:user-1', 'guild-1', {
      id: 'reporter-1',
    } as User);
    const thread = {
      id: 'thread-1',
      isThread: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue(undefined),
      archived: false,
      setArchived: jest.fn().mockResolvedValue(undefined),
    };
    (interaction as any).channel = thread;

    prepareReportClient(client, interaction);

    await handler.handleReportIntakeConfirm(interaction, interaction.customId);

    expect(reportIntakeService.confirmCandidate).toHaveBeenCalledWith({
      intakeId: 'intake-1',
      targetUserId: 'user-1',
      promptMessageId: 'prompt-1',
      confirmedById: 'reporter-1',
      confirmedByStaff: false,
    });
    expect(securityActionService.handleConfirmedReportIntake).toHaveBeenCalledWith(
      targetMember,
      interaction.user,
      {
        reason: 'Report intake target confirmed by reporter.',
        intakeId: 'intake-1',
        attachments: [
          {
            id: 'attachment-1',
            url: 'https://cdn.discordapp.com/screenshot.png',
            contentType: 'image/png',
            size: 1234,
          },
        ],
      }
    );
    expect(reportIntakeService.markSubmitted).toHaveBeenCalledWith({
      intakeId: 'intake-1',
      targetUserId: 'user-1',
      submittedById: 'reporter-1',
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Report submitted.',
    });
    expect(thread.send).toHaveBeenCalledWith({
      content: 'Report submitted for @`test-user`.',
      allowedMentions: { parse: [] },
    });
    expect(thread.setArchived).toHaveBeenCalledWith(true, 'Report intake submitted');
  });

  it('allows configured case responders to confirm an intake for the original reporter', async () => {
    const { client, configService, securityActionService } = getContext();

    const reporter = { id: 'reporter-1', username: 'reporter' } as User;
    const staffMember = {
      ...buildMember('guild-1', 'staff-1'),
      roles: { cache: new Map([['123456789012345678', {}]]) },
    } as unknown as GuildMember;
    const targetMember = buildMember('guild-1', 'user-1');
    const membersFetch = jest.fn().mockImplementation(async (userId: string) => {
      if (userId === 'user-1') return targetMember;
      if (userId === 'staff-1') return staffMember;
      return null;
    });
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      members: { fetch: membersFetch },
    });
    (client as any).users = {
      fetch: jest.fn().mockResolvedValue(reporter),
    };
    configService.getServerConfig.mockResolvedValue({
      settings: {
        case_responder_role_ids: ['123456789012345678'],
        case_responder_routing_mode: 'ping_only',
      },
    } as any);
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.confirmCandidate.mockResolvedValue({
      confirmed: true,
      message: 'confirmed',
      reporterId: 'reporter-1',
      reason: 'Report intake target confirmed by staff.',
    });
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction('report_intake_confirm:intake-1:user-1', 'guild-1', {
      id: 'staff-1',
    } as User);

    prepareReportClient(client, interaction);

    await handler.handleReportIntakeConfirm(interaction, interaction.customId);

    expect(reportIntakeService.confirmCandidate).toHaveBeenCalledWith({
      intakeId: 'intake-1',
      targetUserId: 'user-1',
      promptMessageId: 'prompt-1',
      confirmedById: 'staff-1',
      confirmedByStaff: true,
    });
    expect(securityActionService.handleConfirmedReportIntake).toHaveBeenCalledWith(
      targetMember,
      reporter,
      {
        reason: 'Report intake target confirmed by staff.',
        intakeId: 'intake-1',
      }
    );
    expect(reportIntakeService.markSubmitted).toHaveBeenCalledWith({
      intakeId: 'intake-1',
      targetUserId: 'user-1',
      submittedById: 'staff-1',
    });
  });

  it('edits the deferred reply when report intake submission fails', async () => {
    const { client, securityActionService } = getContext();

    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.confirmCandidate.mockResolvedValue({
      confirmed: true,
      message: 'confirmed',
      reason: 'Report intake target confirmed by reporter.',
    });
    const targetMember = buildMember('guild-1', 'user-1');
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: { fetch: jest.fn().mockResolvedValue(targetMember) },
    });
    securityActionService.handleConfirmedReportIntake.mockRejectedValueOnce(
      new Error('case creation failed')
    );
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction('report_intake_confirm:intake-1:user-1', 'guild-1', {
      id: 'reporter-1',
    } as User);

    try {
      prepareReportClient(client, interaction);
      await handler.handleReportIntakeConfirm(interaction, interaction.customId);
    } finally {
      consoleError.mockRestore();
    }

    expect(reportIntakeService.confirmCandidate).toHaveBeenCalledWith({
      intakeId: 'intake-1',
      targetUserId: 'user-1',
      promptMessageId: 'prompt-1',
      confirmedById: 'reporter-1',
      confirmedByStaff: false,
    });
    expect(reportIntakeService.markSubmitted).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        "Drasil couldn't finish submitting this report. Please ask a moderator to review this thread.",
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it.each(['receipt', 'thread'])(
    'saved rejection is not reported as failed when %s delivery fails',
    async (failure) => {
      const { client } = getContext();

      const reportIntakeService = createReportIntakeService();
      reportIntakeService.rejectCandidates.mockResolvedValue({
        rejected: true,
        message: 'Selection cleared.',
      });
      const handler = createHandler(reportIntakeService);
      const customId = 'report_intake_reject:intake-1:prompt-token';
      const interaction = buildInteraction(customId, 'guild-1', { id: 'reporter-1' } as User);
      const send = (interaction.channel as unknown as { send: jest.Mock }).send;
      if (failure === 'receipt')
        (interaction.editReply as jest.Mock).mockRejectedValueOnce(new Error('receipt denied'));
      else send.mockRejectedValueOnce(new Error('follow-up denied'));
      prepareReportClient(client, interaction);
      await handler.handleReportIntakeReject(interaction, customId);
      expect(
        (interaction.editReply as jest.Mock).mock.calls.some(([payload]) =>
          /error occurred|could not|couldn't/i.test(payload.content)
        )
      ).toBe(false);
      expect(send).toHaveBeenCalled();
    }
  );

  it('records a reporter No answer for report intake candidates', async () => {
    const { client, securityActionService } = getContext();

    const reportIntakeService = createReportIntakeService();
    reportIntakeService.rejectCandidates.mockResolvedValue({
      rejected: true,
      message: 'Okay, I will not submit a report for that target.',
    });
    const threadChannel = {
      id: 'thread-1',
      isThread: jest.fn().mockReturnValue(true),
      send: jest.fn(),
    };
    const handler = createHandler(reportIntakeService);
    const interaction = {
      ...buildInteraction('report_intake_reject:intake-1:prompt-token', 'guild-1', {
        id: 'reporter-1',
      } as User),
      channel: threadChannel,
    } as unknown as ButtonInteraction;

    prepareReportClient(client, interaction);

    await handler.handleReportIntakeConfirm(interaction, interaction.customId);

    expect(reportIntakeService.rejectCandidates).toHaveBeenCalledWith({
      intakeId: 'intake-1',
      promptMessageId: 'prompt-1',
      rejectedById: 'reporter-1',
      promptToken: 'prompt-token',
      rejectedByStaff: false,
    });
    expect(securityActionService.handleConfirmedReportIntake).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Okay, I will not submit a report for that target.',
    });
    expect(threadChannel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('No report submitted.'),
      })
    );
  });

  it('allows moderators to reject report intake candidates', async () => {
    const { client } = getContext();

    mockReportModerator(client);
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.rejectCandidates.mockResolvedValue({
      rejected: true,
      message: 'Okay, I will not submit a report for that target.',
    });
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction('report_intake_reject:intake-1:prompt-token', 'guild-1', {
      id: 'staff-1',
    } as User);

    prepareReportClient(client, interaction);

    await handler.handleReportIntakeConfirm(interaction, interaction.customId);

    expect(reportIntakeService.rejectCandidates).toHaveBeenCalledWith({
      intakeId: 'intake-1',
      promptMessageId: 'prompt-1',
      rejectedById: 'staff-1',
      promptToken: 'prompt-token',
      rejectedByStaff: true,
    });
  });

  it('rejects report intake self-confirmations before submitting a report', async () => {
    const { client } = getContext();

    const reportIntakeService = createReportIntakeService();
    reportIntakeService.confirmCandidate.mockResolvedValue({
      confirmed: true,
      message: 'confirmed',
      reason: 'Report intake target confirmed by reporter.',
    });
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction('report_intake_confirm:intake-1:reporter-1', 'guild-1', {
      id: 'reporter-1',
    } as User);

    prepareReportClient(client, interaction);

    await handler.handleReportIntakeConfirm(interaction, interaction.customId);

    expectNoConfirmation(reportIntakeService);
    expect(interaction.editReply).toHaveBeenCalledWith({ content: 'You cannot report yourself.' });
  });

  it('checks target availability before confirming a report intake target', async () => {
    const { client } = getContext();

    const reportIntakeService = createReportIntakeService();
    reportIntakeService.confirmCandidate.mockResolvedValue({
      confirmed: true,
      message: 'confirmed',
      reason: 'Report intake target confirmed by reporter.',
    });
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: { fetch: jest.fn().mockRejectedValue(new Error('missing member')) },
    });
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction('report_intake_confirm:intake-1:user-1', 'guild-1', {
      id: 'reporter-1',
    } as User);

    prepareReportClient(client, interaction);

    await handler.handleReportIntakeConfirm(interaction, interaction.customId);

    expectNoConfirmation(reportIntakeService);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'The confirmed target is no longer available in this server.',
    });
  });
});
