import { MessageFlags, User } from 'discord.js';
import { KickExecutionError } from '../../services/UserModerationService';
import {
  grantOnlyKickMembersPermission,
  grantOnlyModerationPermission,
  buildInteraction,
  grantInteractionPermissions,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler, openNativeForm, moderationSubmission } = setupInteractions();

  it('consumes native pending confirmation once across overlapping valid submissions', async () => {
    const { configService, userModerationService } = getContext();

    const { handler, modalId } = await openNativeForm();
    let releasePolicyRead = (): void => {
      throw new Error('Policy read not arranged');
    };
    let signalPolicyRead = (): void => {
      throw new Error('Policy read signal not arranged');
    };
    const heldPolicyRead = new Promise<void>((resolve) => {
      releasePolicyRead = resolve;
    });
    const policyReadStarted = new Promise<void>((resolve) => {
      signalPolicyRead = resolve;
    });
    (configService.getServerConfig as jest.Mock).mockImplementationOnce(async () => {
      signalPolicyRead();
      await heldPolicyRead;
      return { settings: {} };
    });

    const valid = moderationSubmission(modalId, 'first-confirmation');
    const first = handler.handleModalSubmit(valid);
    await policyReadStarted;
    const second = moderationSubmission(modalId, 'second-confirmation');
    try {
      expect(valid.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      await handler.handleModalSubmit(second);
    } finally {
      releasePolicyRead();
      await first;
    }

    expect(userModerationService.banUser).toHaveBeenCalledTimes(1);
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(second.reply).toHaveBeenCalledWith({
      content: 'That confirmation expired. Start the action again if you still want to continue.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('consumes valid native confirmation when policy denies it before a later retry', async () => {
    const { configService, userModerationService } = getContext();

    const { handler, modalId } = await openNativeForm();
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: { moderator_ban_action_enabled: false },
    });
    const denied = moderationSubmission(modalId, 'denied-confirmation');
    await handler.handleModalSubmit(denied);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(denied.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Drasil ban actions are disabled for this server or the bot lacks Ban Members permission.',
      })
    );

    (configService.getServerConfig as jest.Mock).mockResolvedValue({ settings: {} });
    const retry = moderationSubmission(modalId, 'retried-confirmation');
    await handler.handleModalSubmit(retry);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(retry.reply).toHaveBeenCalledWith({
      content: 'That confirmation expired. Start the action again if you still want to continue.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([
    'ban_reason',
    'kick_reason',
    'expired',
    'wrong_actor',
    'wrong_guild',
    'permission_loss',
    'malformed',
  ] as const)('native confirmation blocks %s before enforcement', async (scenario) => {
    const { configService, userModerationService } = getContext();

    jest.useFakeTimers();
    try {
      const action = scenario === 'kick_reason' ? 'kick' : 'ban';
      const { handler, modalId } = await openNativeForm(action);
      const submit = moderationSubmission(modalId, 'submit-1');
      if (action === 'kick') grantOnlyKickMembersPermission(submit);
      if (scenario.endsWith('reason')) {
        (configService.getServerConfig as jest.Mock).mockResolvedValue({
          settings: {
            moderator_ban_action_requires_reason: true,
            moderator_kick_action_requires_reason: true,
          },
        });
        Object.assign(submit, { fields: { getTextInputValue: () => '  ' } });
      }
      if (scenario === 'expired') jest.advanceTimersByTime(10 * 60 * 1000 + 1);
      if (scenario === 'wrong_actor') Object.assign(submit, { user: { id: 'other' } });
      if (scenario === 'wrong_guild') Object.assign(submit, { guildId: 'other' });
      if (scenario === 'permission_loss') grantOnlyModerationPermission(submit);
      if (scenario === 'malformed') Object.assign(submit, { customId: modalId + ':other' });
      await handler.handleModalSubmit(submit);
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      if (scenario.endsWith('reason') || scenario === 'permission_loss') {
        expect(submit.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect((submit.editReply as jest.Mock).mock.calls[0][0].content).toMatch(
          scenario === 'permission_loss' ? /permission/i : /reason is required/i
        );
      } else
        expect(submit.reply).toHaveBeenCalledWith(
          expect.objectContaining({
            flags: MessageFlags.Ephemeral,
            content: expect.stringMatching(/expired/i),
          })
        );
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails closed if fresh settings are unavailable and consumes the submitted form', async () => {
    const { configService, userModerationService } = getContext();

    const { handler, modalId } = await openNativeForm();
    configService.getServerConfig.mockRejectedValueOnce(new Error('config read failed'));
    const submit = moderationSubmission(modalId, 'unavailable');
    await handler.handleModalSubmit(submit);
    expect(submit.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/could not check|could not verify/i),
      })
    );
    await handler.handleModalSubmit(moderationSubmission(modalId, 'retry'));
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
  });

  it('expires shipped intermediate confirmation buttons without granting an action', async () => {
    const { userModerationService } = getContext();

    const handler = createHandler();
    const button = buildInteraction('moderation_action_confirm:confirm:old', 'guild-1', {
      id: 'moderator-1',
    } as User);
    grantInteractionPermissions(button);
    await handler.handleButtonInteraction(button);
    expect(button.reply).toHaveBeenCalledWith({
      content: expect.stringMatching(/expired/i),
      flags: MessageFlags.Ephemeral,
    });
    expect(button.showModal).not.toHaveBeenCalled();
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
  });

  it.each([
    ['ban', false, '   ', 'Banned by moderator action'],
    ['ban', true, 'Reviewed evidence', 'Reviewed evidence'],
    ['kick', true, '', 'Kicked by moderator action'],
    ['kick', false, 'Reviewed evidence', 'Reviewed evidence'],
  ] as const)(
    'submits one %s form from a message=%s without a second confirmation',
    async (action, fromMessage, input, expectedReason) => {
      const { client, userModerationService } = getContext();

      const fetchMessage = jest
        .fn()
        .mockResolvedValue({ guildId: 'guild-1', author: { id: 'user-1' } });
      (client.channels.fetch as jest.Mock).mockResolvedValue({ messages: { fetch: fetchMessage } });
      const { handler, modalId } = await openNativeForm(action, fromMessage);
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      const submit = moderationSubmission(modalId, 'submit-1');
      if (action === 'kick') grantOnlyKickMembersPermission(submit);
      Object.assign(submit, { fields: { getTextInputValue: () => input } });
      await handler.handleModalSubmit(submit);
      expect(submit.reply).not.toHaveBeenCalled();
      expect(submit.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      expect(submit.editReply).toHaveBeenCalledWith({
        content:
          action === 'ban'
            ? 'Banned <@user-1> from this server.'
            : 'Kicked <@user-1> from this server.',
        allowedMentions: { parse: [] },
      });
      if (fromMessage) {
        expect(client.channels.fetch).toHaveBeenCalledWith('channel-1');
        expect(fetchMessage).toHaveBeenCalledWith('message-1');
      }
      const chosen =
        action === 'ban' ? userModerationService.banUser : userModerationService.kickUser;
      const other =
        action === 'kick' ? userModerationService.banUser : userModerationService.kickUser;
      expect(chosen).toHaveBeenCalledTimes(1);
      expect(chosen).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        expectedReason,
        submit.user
      );
      expect(other).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['kicked', 'persistence', 'Kicked <@user-1>. Drasil could not save all moderation updates.'],
    ['kicked', 'notification', 'Kicked <@user-1>. Drasil could not deliver all notifications.'],
    [
      'failed',
      'kick',
      'Discord rejected the kick for <@user-1>. Check permissions and role hierarchy.',
    ],
    ['failed', 'persistence', 'Drasil could not prepare the kick for <@user-1>. No kick was sent.'],
    [
      'unknown',
      'kick',
      'The kick outcome for <@user-1> could not be confirmed. Check the member and audit log before trying again.',
    ],
  ] as const)(
    'reports a %s kick at %s without leaking private details',
    async (outcome, step, expected) => {
      const { userModerationService } = getContext();

      const { handler, modalId } = await openNativeForm('kick');
      const submit = moderationSubmission(modalId, 'kick-outcome');
      grantOnlyKickMembersPermission(submit);
      userModerationService.kickUser.mockRejectedValueOnce(
        new KickExecutionError(outcome, step, new Error('Internal details and Reviewed evidence'))
      );

      await handler.handleModalSubmit(submit);

      expect(userModerationService.kickUser).toHaveBeenCalledTimes(1);
      expect(submit.editReply).toHaveBeenCalledWith({
        content: expected,
        allowedMentions: { parse: [] },
      });
    }
  );

  it('cancelling a reason form has no effect and reopening gets a distinct nonce', async () => {
    const { userModerationService } = getContext();

    const first = await openNativeForm();
    const second = await openNativeForm('ban', false, first.handler);
    expect(second.modalId).not.toBe(first.modalId);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
  });

  it('rejects a mismatched selected message before acting', async () => {
    const { client, userModerationService } = getContext();

    const { handler, modalId } = await openNativeForm('ban', true);
    (client.channels.fetch as jest.Mock).mockResolvedValue({
      messages: { fetch: async () => ({ guildId: 'guild-1', author: { id: 'other' } }) },
    });
    const submit = moderationSubmission(modalId, 'changed-message');
    await handler.handleModalSubmit(submit);
    expect(submit.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/changed|no longer/i),
      })
    );
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
  });

  it.each([
    'moderation_action_reason:ban:user-1',
    'moderation_action_reason:kick:user-1:channel-1:message-1',
    'moderation_action_confirm:modal:old',
    'observed:ban_modal:user-1:det-1',
    'observed:kick_modal:user-1:det-1',
    'verification:ban_modal:user-1',
    'verification:kick_modal:user-1',
    'report_ban:report-1:user-1',
  ])('expires previously issued modal %s without granting a new confirmation', async (oldId) => {
    const { userModerationService, securityActionService } = getContext();

    const handler = createHandler();
    const submit = moderationSubmission(oldId, 'submit-1');
    grantInteractionPermissions(submit);
    await handler.handleModalSubmit(submit);
    expect(submit.reply).toHaveBeenCalledWith({
      content: expect.stringMatching(/expired/i),
      flags: MessageFlags.Ephemeral,
    });
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
  });
});
