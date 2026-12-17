import { ActionRowBuilder, MessageFlags, ModalSubmitInteraction, User } from 'discord.js';
import { MODERATOR_KICK_ACTION_ENABLED_SETTING_KEY } from '../../utils/detectionResponseSettings';
import { buildAdminActionCustomId } from '../../utils/adminActionCustomIds';
import {
  buildInteraction,
  grantInteractionPermissions,
  issueModerationModal,
  grantOnlyKickMembersPermission,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

function kickModal(reason = 'observed kick reason') {
  return {
    guildId: 'guild-1',
    user: { id: 'admin-1' } as User,
    fields: {
      getTextInputValue: jest.fn(() => reason),
    },
    deferReply: jest.fn().mockResolvedValue(undefined),
    editReply: jest.fn().mockResolvedValue(undefined),
    reply: jest.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  } as unknown as ModalSubmitInteraction;
}

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler, enableObservedKickActions, moderationSubmission } =
    setupInteractions();

  it('handles observed open case button', async () => {
    const { securityActionService } = getContext();

    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_open:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.openObservedDetectionCase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      'det-1',
      interaction.user
    );
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Opened a verification case for <@user-1>.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('does not open cases from old observed restrict custom ID codes', async () => {
    const { securityActionService } = getContext();

    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:cor:o:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.openObservedDetectionCase).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Unknown admin action.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each(['observed_kick', 'confirm_observed_kick'])(
    'shows an observed kick reason modal from %s without another button',
    async (action) => {
      const { securityActionService } = getContext();

      enableObservedKickActions();
      const handler = createHandler();
      const interaction = buildInteraction(
        buildAdminActionCustomId(action, 'observed', 'user-1', 'det-1'),
        'guild-1',
        {
          id: 'admin-1',
        } as User
      );
      grantInteractionPermissions(interaction);

      await handler.handleButtonInteraction(interaction);

      expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
      expect(interaction.showModal).toHaveBeenCalledTimes(1);
      const modal = (interaction.showModal as jest.Mock).mock.calls[0][0] as any;
      expect(modal.toJSON().components[0].content).toMatch(
        /removed from the server but can rejoin/i
      );
      expect(modal.toJSON().components[0].content).toContain('user-1');
      expect(modal.toJSON().components[0].content).toContain('guild-1');
      expect(interaction.update).not.toHaveBeenCalled();
    }
  );

  it('reports observed kick failures after modal submission', async () => {
    const { securityActionService } = getContext();

    enableObservedKickActions();
    securityActionService.kickObservedDetection.mockRejectedValueOnce(
      new Error('Discord rejected')
    );
    const handler = createHandler();
    const interaction = kickModal();
    grantInteractionPermissions(interaction);

    await issueModerationModal(handler, interaction, 'observed_kick');
    await handler.handleModalSubmit(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('could not be confirmed'),
      })
    );
  });

  it.each(['kick', 'confirm_kick'])('opens one case kick form from %s', async (action) => {
    const { userModerationService } = getContext();

    const handler = createHandler();
    const interaction = buildInteraction(
      buildAdminActionCustomId(action, 'case', 'user-1'),
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = (interaction.showModal as jest.Mock).mock.calls[0][0] as any;
    expect(modal.toJSON().components[0].content).toMatch(/removed from the server but can rejoin/i);
    expect(modal.toJSON().components[0].content).toMatch(/(resolve|close)/i);
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it('submits case kick modal with the default reason when blank', async () => {
    const { userModerationService } = getContext();

    const handler = createHandler();
    const interaction = kickModal(' ');
    grantInteractionPermissions(interaction);

    await issueModerationModal(handler, interaction, 'kick');
    await handler.handleModalSubmit(interaction);

    expect(userModerationService.kickUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      'Kicked by moderator during verification',
      interaction.user,
      undefined,
      undefined,
      { caseId: 'ver-1', revision: 0 }
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Kicked <@user-1> and resolved pending verification cases as kicked.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
    });
  });

  it('submits observed kick modal with the provided reason', async () => {
    const { securityActionService } = getContext();

    enableObservedKickActions();
    const handler = createHandler();
    const interaction = kickModal();
    grantInteractionPermissions(interaction);

    await issueModerationModal(handler, interaction, 'observed_kick');
    await handler.handleModalSubmit(interaction);

    expect(securityActionService.kickObservedDetection).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      'det-1',
      interaction.user,
      'observed kick reason'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Kicked <@user-1> from the observed alert.',
      allowedMentions: { parse: [] },
    });
  });

  it('blocks confirmed case kick when the case kick policy is disabled', async () => {
    const { configService, userModerationService } = getContext();

    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: { [MODERATOR_KICK_ACTION_ENABLED_SETTING_KEY]: false },
    });
    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:confirm_kick:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content:
        'Drasil case kick actions are disabled for this server or the bot lacks Kick Members permission.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('blocks confirmed observed kick when the observed kick policy is disabled', async () => {
    const { securityActionService } = getContext();

    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_kick:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content:
        'Drasil observed alert kick actions are disabled for this server or the bot lacks Kick Members permission.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('refuses an observed kick control bound to a case surface', async () => {
    const handler = createHandler();
    const click = buildInteraction(
      buildAdminActionCustomId('observed_kick', 'case', 'user-1', 'det-1', 'ver-1'),
      'guild-1',
      { id: 'moderator-1' } as User
    );
    grantOnlyKickMembersPermission(click);
    await handler.handleButtonInteraction(click);
    expect(click.showModal).not.toHaveBeenCalled();
    expect(click.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });

  it('rejects an observed kick if its linked report changes while the form is open', async () => {
    const { securityActionService } = getContext();

    enableObservedKickActions();
    const detection = { id: 'det-1', server_id: 'guild-1', user_id: 'user-1' };
    const findById = jest.fn().mockResolvedValue(detection);
    const handler = createHandler({ detectionEventsRepository: { findById } as never });
    const submit = moderationSubmission('', 'changed-link');
    grantOnlyKickMembersPermission(submit);
    await issueModerationModal(handler, submit, 'observed_kick');
    findById.mockResolvedValue({ ...detection, metadata: { reportIntakeId: 'other-report' } });

    await handler.handleModalSubmit(submit);
    expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
    expect(submit.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/alert changed/i),
      })
    );
  });
});
