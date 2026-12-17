import {
  ActionRowBuilder,
  ButtonBuilder,
  MessageFlags,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  User,
} from 'discord.js';
import {
  buildAdminActionCustomId,
  parseAdminActionCustomId,
} from '../../utils/adminActionCustomIds';
import {
  buildInteraction,
  grantOnlyBanMembersPermission,
  buildVerificationEvent,
  grantInteractionPermissions,
  issueModerationModal,
  buildMember,
  grantOnlyModerationPermission,
  guildMembersWithAccess,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';
import { modalReplies } from '../fakes/interactionReplies';

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler, enableModeratorBanActions, moderationSubmission } =
    setupInteractions();

  it.each([
    ['verify_user-1', 'You need moderation permissions to verify a user.'],
    ['ban_user-1', 'You need Ban Members permission to ban a user.'],
    ['thread_user-1', 'You need moderation permissions to create a verification thread.'],
    ['history_user-1', 'You need moderation permissions to view history.'],
    ['reopen_user-1', 'You need moderation permissions to reopen verification.'],
  ])(
    'denies legacy moderation button %s without moderator permissions',
    async (customId, message) => {
      const {
        client,
        userModerationService,
        threadManager,
        notificationManager,
        securityActionService,
      } = getContext();

      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        members: guildMembersWithAccess(false),
      });
      const handler = createHandler();
      const interaction = buildInteraction(customId, 'guild-1', { id: 'viewer-1' } as User);
      Object.assign(interaction, {
        memberPermissions: { has: jest.fn().mockReturnValue(false) },
      });

      await handler.handleButtonInteraction(interaction);

      expect(interaction.reply).toHaveBeenCalledWith({
        content: message,
        flags: MessageFlags.Ephemeral,
      });
      expect(interaction.deferUpdate).not.toHaveBeenCalled();
      expect(userModerationService.verifyUser).not.toHaveBeenCalled();
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
      expect(notificationManager.handleHistoryButtonClick).not.toHaveBeenCalled();
      expect(securityActionService.reopenVerification).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['verify_user-1', 'You need moderation permissions to verify a user.'],
    ['thread_user-1', 'You need moderation permissions to create a verification thread.'],
    ['history_user-1', 'You need moderation permissions to view history.'],
    ['reopen_user-1', 'You need moderation permissions to reopen verification.'],
  ])(
    'denies non-ban legacy button %s with only BanMembers permission',
    async (customId, message) => {
      const {
        client,
        userModerationService,
        threadManager,
        notificationManager,
        securityActionService,
      } = getContext();

      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        members: {
          fetch: jest.fn().mockResolvedValue({
            permissions: {
              has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.BanMembers),
            },
          }),
        },
      });
      const handler = createHandler();
      const interaction = buildInteraction(customId, 'guild-1', { id: 'ban-mod-1' } as User);
      grantOnlyBanMembersPermission(interaction);

      await handler.handleButtonInteraction(interaction);

      expect(interaction.reply).toHaveBeenCalledWith({
        content: message,
        flags: MessageFlags.Ephemeral,
      });
      expect(userModerationService.verifyUser).not.toHaveBeenCalled();
      expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
      expect(notificationManager.handleHistoryButtonClick).not.toHaveBeenCalled();
      expect(securityActionService.reopenVerification).not.toHaveBeenCalled();
    }
  );

  it('allows ban confirmation with only BanMembers permission', async () => {
    const { userModerationService } = getContext();

    enableModeratorBanActions();
    const handler = createHandler();
    const interaction = buildInteraction('ban_user-1', 'guild-1', {
      id: 'ban-mod-1',
    } as User);
    grantOnlyBanMembersPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
  });

  it.each(['verify', 'ban'] as const)(
    'binds legacy notification to its original case before the ephemeral %s menu click',
    async (action) => {
      const { client, verificationEventRepository, userModerationService } = getContext();

      enableModeratorBanActions();
      Object.assign(await client.guilds.fetch('guild-1'), {
        bans: { fetch: jest.fn(async () => null) },
      });
      const original = buildVerificationEvent('ver-original', 'user-1');
      const newer = buildVerificationEvent('ver-new', 'user-1');
      verificationEventRepository.findByUserAndServer.mockResolvedValue([newer, original]);
      verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(newer);
      verificationEventRepository.findById.mockImplementation(async (id) =>
        id === original.id ? original : newer
      );
      const handler = createHandler();
      const notification = buildInteraction(
        buildAdminActionCustomId('menu', 'case', 'user-1'),
        'guild-1',
        { id: 'admin-1' } as User
      );
      Object.assign(notification, {
        message: { id: original.notification_message_id },
        channelId: 'admin-text-channel',
      });
      grantInteractionPermissions(notification);
      await handler.handleButtonInteraction(notification);
      const menu = (notification.reply as jest.Mock).mock.calls.at(-1)?.[0];
      const button = menu.components
        .flatMap((row: ActionRowBuilder<ButtonBuilder>) => row.components)
        .map((component: ButtonBuilder) => component.toJSON())
        .find(
          (component: { custom_id?: string }) =>
            component.custom_id && parseAdminActionCustomId(component.custom_id)?.action === action
        );
      expect(button?.custom_id).toBeDefined();
      expect(parseAdminActionCustomId(button.custom_id)?.verificationEventId).toBe(original.id);
      const ephemeral = buildInteraction(button.custom_id, 'guild-1', notification.user);
      Object.assign(ephemeral, {
        message: { id: 'distinct-ephemeral-menu' },
        channelId: 'admin-text-channel',
      });
      grantInteractionPermissions(ephemeral);
      await handler.handleButtonInteraction(ephemeral);
      if (action === 'verify') {
        expect(ephemeral.update).toHaveBeenCalledTimes(1);
        const confirmation = (
          ephemeral.update as jest.Mock
        ).mock.calls[0][0].components[0].components[0].toJSON();
        expect(parseAdminActionCustomId(confirmation.custom_id)?.verificationEventId).toBe(
          original.id
        );
      } else {
        expect(ephemeral.showModal).toHaveBeenCalledTimes(1);
        const submission = {
          id: 'modal-submit',
          customId: (ephemeral.showModal as jest.Mock).mock.calls[0][0].toJSON().custom_id,
          guildId: 'guild-1',
          user: notification.user,
          fields: { getTextInputValue: jest.fn(() => 'review') },
          deferReply: jest.fn(),
          editReply: jest.fn(),
          reply: jest.fn(),
        } as unknown as ModalSubmitInteraction;
        grantInteractionPermissions(submission);
        await handler.handleModalSubmit(submission);
        expect(userModerationService.banUser).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['ban', true],
    ['kick', true],
    ['ban', false],
    ['kick', false],
  ] as const)(
    'checks fresh required-reason policy for blank %s modal, fresh required=%s',
    async (action, freshRequired) => {
      const { configService, userModerationService } = getContext();

      configService.getServerConfig.mockImplementation(
        async (guildId, options) =>
          ({
            guild_id: guildId,
            settings: {
              moderator_ban_action_enabled: true,
              moderator_kick_action_enabled: true,
              moderator_ban_action_requires_reason:
                action === 'ban' && Boolean(options?.forceRefresh) && freshRequired,
              moderator_kick_action_requires_reason:
                action === 'kick' && Boolean(options?.forceRefresh) && freshRequired,
            },
          }) as any
      );
      const handler = createHandler();
      const submission = {
        id: 'modal-submit',
        guildId: 'guild-1',
        user: { id: 'admin-1' },
        fields: { getTextInputValue: jest.fn(() => '  ') },
        deferReply: jest.fn(),
        editReply: jest.fn(),
        reply: jest.fn(),
      } as unknown as ModalSubmitInteraction;
      grantInteractionPermissions(submission);
      await issueModerationModal(handler, submission, action);
      await handler.handleModalSubmit(submission);
      const effect =
        action === 'ban' ? userModerationService.banUser : userModerationService.kickUser;
      if (freshRequired) expect(effect).not.toHaveBeenCalled();
      else
        expect(effect).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'user-1' }),
          action === 'ban'
            ? 'Banned by moderator during verification'
            : 'Kicked by moderator during verification',
          submission.user,
          undefined,
          undefined,
          { caseId: 'ver-1', revision: 0 }
        );
      expect(configService.getServerConfig).toHaveBeenCalledWith('guild-1', {
        forceRefresh: true,
        failOnReadError: true,
      });
    }
  );

  it('does not rebind an unexpired case modal to a newer case', async () => {
    const { verificationEventRepository, userModerationService } = getContext();

    enableModeratorBanActions();
    const handler = createHandler();
    const first = buildInteraction(
      buildAdminActionCustomId('ban', 'case', 'user-1', undefined, 'ver-1'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    const second = buildInteraction(
      buildAdminActionCustomId('ban', 'case', 'user-1', undefined, 'ver-new'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantInteractionPermissions(first);
    grantInteractionPermissions(second);
    await handler.handleButtonInteraction(first);
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(
      buildVerificationEvent('ver-new', 'user-1')
    );
    await handler.handleButtonInteraction(second);
    expect(first.showModal).toHaveBeenCalledTimes(1);
    expect(second.showModal).toHaveBeenCalledTimes(1);
    const firstId = (first.showModal as jest.Mock).mock.calls[0][0].toJSON().custom_id;
    const secondId = (second.showModal as jest.Mock).mock.calls[0][0].toJSON().custom_id;
    expect(secondId).not.toBe(firstId);
    const stale = moderationSubmission(firstId, 'stale-attempt');
    Object.assign(stale, { user: first.user });
    await handler.handleModalSubmit(stale);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(stale.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringMatching(/case.*(changed|active|stale)/i) })
    );
  });

  it.each(['ban', 'kick'] as const)(
    'rejects a %s form when the same case reopens at a new revision',
    async (action) => {
      const { verificationEventRepository, userModerationService } = getContext();

      const handler = createHandler();
      const submission = moderationSubmission('', 'stale-revision');
      grantInteractionPermissions(submission);
      await issueModerationModal(handler, submission, action);
      const reopened = { ...buildVerificationEvent('ver-1', 'user-1'), case_revision: 1 };
      verificationEventRepository.findById.mockResolvedValue(reopened);
      verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(reopened);

      await handler.handleModalSubmit(submission);

      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      expect(submission.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringMatching(/case changed/i),
        })
      );
    }
  );

  it.each(['member', 'departed'] as const)(
    'rejects a %s ban if the case reopens while the Discord lookup is pending',
    async (membership) => {
      const { client, verificationEventRepository, userModerationService } = getContext();

      const handler = createHandler();
      const submission = moderationSubmission('', 'reopened-during-lookup');
      await issueModerationModal(handler, submission);
      const guild = await client.guilds.fetch('guild-1');
      (guild.members.fetch as jest.Mock).mockImplementationOnce(async () => {
        const reopened = { ...buildVerificationEvent('ver-1', 'user-1'), case_revision: 1 };
        verificationEventRepository.findById.mockResolvedValue(reopened);
        verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(reopened);
        if (membership === 'departed')
          throw Object.assign(new Error('Unknown member'), { code: 10007 });
        return buildMember('guild-1', 'user-1');
      });

      await handler.handleModalSubmit(submission);

      expect(guild.members.fetch).toHaveBeenCalledWith({ user: 'user-1', force: true });
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
      expect(submission.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringMatching(/case changed/i) })
      );
    }
  );

  it.each(['expired', 'wrong_actor', 'wrong_action'] as const)(
    'rejects %s case modal evidence before moderation effects',
    async (failure) => {
      const { userModerationService } = getContext();

      enableModeratorBanActions();
      const handler = createHandler();
      const interaction = {
        guildId: 'guild-1',
        user: { id: 'admin-1' },
        fields: { getTextInputValue: jest.fn(() => 'reason') },
        deferReply: jest.fn(),
        editReply: jest.fn(),
        reply: jest.fn(),
      } as unknown as ModalSubmitInteraction;
      grantInteractionPermissions(interaction);
      await issueModerationModal(handler, interaction);
      const clock =
        failure === 'expired'
          ? jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60 * 1000 + 1)
          : null;
      if (failure === 'wrong_actor') Object.assign(interaction, { user: { id: 'another-admin' } });
      if (failure === 'wrong_action')
        Object.assign(interaction, { customId: interaction.customId + ':kick' });
      try {
        await handler.handleModalSubmit(interaction);
      } finally {
        clock?.mockRestore();
      }
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
    }
  );

  it.each([
    { scenario: 'final notes', notes: 'admin final notes', reason: 'admin final notes' },
    {
      scenario: 'the default reason when notes are blank',
      notes: '   ',
      reason: 'Banned by moderator during verification',
    },
  ])('submits verifier ban modal with $scenario', async ({ notes, reason }) => {
    const { userModerationService } = getContext();

    enableModeratorBanActions();
    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn(() => notes),
      },
      ...modalReplies(),
    } as unknown as ModalSubmitInteraction;
    grantOnlyBanMembersPermission(interaction);

    await issueModerationModal(handler, interaction);
    await handler.handleModalSubmit(interaction);

    expect(userModerationService.banUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      reason,
      interaction.user,
      undefined,
      undefined,
      { caseId: 'ver-1', revision: 0 }
    );
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/banned.*user-1/i),
      })
    );
  });

  it('submits verifier ban modal by ID when the member left', async () => {
    const { client, verificationEventRepository, userModerationService } = getContext();

    enableModeratorBanActions();
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
        fetch: jest.fn().mockRejectedValue({ code: 10007 }),
      },
    });
    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn(() => 'ban after leave'),
      },
      ...modalReplies(),
    } as unknown as ModalSubmitInteraction;
    grantOnlyBanMembersPermission(interaction);

    verificationEventRepository.findById.mockResolvedValue(
      buildVerificationEvent('ver-1', 'user-left')
    );
    const effect = await issueModerationModal(handler, interaction, 'ban', 'user-left');
    expect(effect).toMatch(/by ID/i);
    expect(effect).toMatch(/(left|no longer|not a member|outside)/i);
    await handler.handleModalSubmit(interaction);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'guild-1' }),
      'user-left',
      'ban after leave',
      interaction.user,
      undefined,
      undefined,
      { caseId: 'ver-1', revision: 0 }
    );
  });

  it('rejects verifier ban modal submission without BanMembers permission', async () => {
    const { userModerationService } = getContext();

    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'viewer-1' } as User,
      memberPermissions: { has: jest.fn().mockReturnValue(false) },
      fields: {
        getTextInputValue: jest.fn(),
      },
      ...modalReplies(),
    } as unknown as ModalSubmitInteraction;

    grantOnlyBanMembersPermission(interaction);
    await issueModerationModal(handler, interaction);
    grantOnlyModerationPermission(interaction);
    await handler.handleModalSubmit(interaction);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(interaction.fields.getTextInputValue).not.toHaveBeenCalled();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'You need Ban Members permission to ban a user.',
      })
    );
  });
});
