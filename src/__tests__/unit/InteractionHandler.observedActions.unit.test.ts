import { ActionRowBuilder, ButtonBuilder, MessageFlags, User } from 'discord.js';
import { InteractionHandler } from '../../controllers/InteractionHandler';
import { AdminActionType } from '../../repositories/types';
import {
  MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY,
  MODERATOR_BAN_ACTION_REQUIRES_REASON_SETTING_KEY,
} from '../../utils/detectionResponseSettings';
import {
  buildInteraction,
  grantInteractionPermissions,
  buildHandler,
  guildMembersWithAccess,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';
import { expectDeferredBeforeGuildFetch } from '../fakes/interactionReplies';

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupInteractions();

  it('shows observed ban modal using configured reason policy', async () => {
    const { configService } = getContext();

    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: {
        [MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY]: true,
        [MODERATOR_BAN_ACTION_REQUIRES_REASON_SETTING_KEY]: true,
      },
    });
    const handler = createHandler();
    const interaction = buildInteraction('observed:ban:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = (interaction.showModal as jest.Mock).mock.calls[0][0] as any;
    expect(modal.toJSON().components[0].content).toMatch(/will queue the ban/i);
    expect(modal.toJSON().components[1].component.required).toBe(true);
  });

  it('handles observed false positive dismissal', async () => {
    const { securityActionService, client } = getContext();

    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_false_positive:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.dismissObservedDetection).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      interaction.user,
      AdminActionType.FALSE_POSITIVE
    );
    expect(client.guilds.fetch).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Marked the detection for <@user-1> as a false positive.',
      components: [],
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it('closes automatic response through the Discord binding without fetching the absent target', async () => {
    const {
      client,
      notificationManager,
      userModerationService,
      securityActionService,
      configService,
      verificationEventRepository,
      threadManager,
      adminActionRepository,
    } = getContext();

    const response = {
      action: 'kick',
      outcome: 'kicked',
      caseId: null,
      attention: 'resolved',
      failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      updatedAt: '2026-11-11T00:00:00.000Z',
    };
    const args: ConstructorParameters<typeof InteractionHandler> = [
      client,
      notificationManager,
      userModerationService,
      securityActionService,
      configService,
      verificationEventRepository,
      threadManager,
      adminActionRepository,
    ];
    args[14] = {
      findById: jest.fn(async () => ({
        server_id: 'guild-1',
        user_id: 'user-1',
        metadata: {
          observed_action: 'kick',
          automatic_moderation_response: response,
        },
      })),
    } as unknown as NonNullable<(typeof args)[14]>;
    const handler = buildHandler(...args);
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_dismiss:observed:user-1:det-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantInteractionPermissions(interaction);
    await handler.handleButtonInteraction(interaction);
    expect(securityActionService.dismissObservedDetection).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      interaction.user,
      AdminActionType.DISMISS
    );
    expect(client.guilds.fetch).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Closed the review alert for <@user-1>. Its recorded outcome stays in history.',
      components: [],
    });
  });

  it('handles observed close report confirmation as an observed dismissal', async () => {
    const { securityActionService } = getContext();

    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_close_report:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.dismissObservedDetection).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      interaction.user,
      AdminActionType.DISMISS
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Closed the report for <@user-1>.',
      components: [],
    });
  });

  it('confirms the direct observed close report button as a report closeout', async () => {
    const { securityActionService } = getContext();

    const handler = createHandler();
    const interaction = buildInteraction('observed:close_report:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Close this report for <@user-1> without additional moderation action?',
        flags: MessageFlags.Ephemeral,
      })
    );
    const components = (interaction.reply as jest.Mock).mock.calls[0][0].components;
    const buttons = components.flatMap(
      (row: ActionRowBuilder<ButtonBuilder>) => row.toJSON().components
    ) as Array<{ custom_id?: string; label?: string }>;
    expect(buttons[0]).toMatchObject({
      custom_id: 'admin_actions:cocr:o:user-1:det-1',
      label: 'Confirm Close Report',
    });
    expect(securityActionService.dismissObservedDetection).not.toHaveBeenCalled();
  });

  it('acknowledges observed dismiss menu before fetching permissions', async () => {
    const { client } = getContext();

    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: guildMembersWithAccess(true),
    });
    const handler = createHandler();
    const interaction = buildInteraction('observed:dismiss_menu:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);

    await handler.handleButtonInteraction(interaction);

    expectDeferredBeforeGuildFetch(interaction, client);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Dismiss only closes this alert. False Positive records that this specific detection was incorrect; future independent detections can still notify.',
      components: expect.any(Array),
    });
  });

  it('shows confirmation for observed popup action before fetching permissions', async () => {
    const { client, securityActionService } = getContext();

    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: guildMembersWithAccess(true),
    });
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:observed_false_positive:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );

    await handler.handleButtonInteraction(interaction);

    expect(interaction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Mark this observed alert'),
        components: expect.any(Array),
      })
    );
    expect(client.guilds.fetch).not.toHaveBeenCalled();
    expect(securityActionService.dismissObservedDetection).not.toHaveBeenCalled();
  });

  it('keeps confirmed observed action permission denial private', async () => {
    const { client, securityActionService } = getContext();

    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: guildMembersWithAccess(false),
    });
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_dismiss:observed:user-1:det-1',
      'guild-1',
      {
        id: 'viewer-1',
      } as User
    );

    await handler.handleButtonInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'You need moderation permissions to use this observed action.',
      flags: MessageFlags.Ephemeral,
    });
    expect(securityActionService.dismissObservedDetection).not.toHaveBeenCalled();
  });

  it('handles observed false positive undo', async () => {
    const { securityActionService } = getContext();

    securityActionService.undoObservedDetectionAction.mockResolvedValueOnce(
      AdminActionType.FALSE_POSITIVE
    );
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_undo_dismiss:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.undoObservedDetectionAction).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      interaction.user
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Undid the dismissal and reverted the false-positive indication for <@user-1>.',
      components: [],
    });
  });
});
