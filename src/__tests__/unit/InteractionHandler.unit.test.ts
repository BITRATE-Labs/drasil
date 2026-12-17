import { ActionRowBuilder, Message, MessageFlags, ModalSubmitInteraction, User } from 'discord.js';
import { IRoleGateService } from '../../services/RoleGateService';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  ReportIntakeStatus,
} from '../../repositories/types';
import {
  OPEN_CASE_CONTEXT_REASON_FIELD_ID,
  buildOpenCaseContextModalCustomId,
  buildOpenCaseMessageContextModalCustomId,
} from '../../controllers/CaseCommandHandler';
import { buildReportIntakeAdminActionsCustomId } from '../../utils/reportIntakeAdminActions';
import {
  buildMember,
  buildInteraction,
  grantInteractionPermissions,
  buildVerificationEvent,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';
import { withModerationPermission } from '../fakes/moderationMocks';

function closeCaseButton() {
  return buildInteraction('admin_actions:confirm_close_no_action:case:user-1', 'guild-1', {
    id: 'admin-1',
  } as User);
}

function unavailableRoleGate() {
  return {
    previewResolution: jest.fn().mockRejectedValue(new Error('role gate unavailable')),
    formatResolutionConfirmation: jest.fn().mockReturnValue(null),
    applyResolution: jest.fn().mockResolvedValue({ applied: true }),
  } as unknown as jest.Mocked<IRoleGateService>;
}

function expectCaseClosedReply(interaction: ReturnType<typeof closeCaseButton>) {
  expect(interaction.followUp).toHaveBeenCalledWith({
    content: 'Closed 1 pending verification case for <@user-1> with no action.',
    components: [expect.any(ActionRowBuilder)],
    allowedMentions: { parse: [] },
    flags: MessageFlags.Ephemeral,
  });
}

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupInteractions();

  async function submitCloseCase(handler: ReturnType<typeof createHandler>) {
    const interaction = closeCaseButton();
    grantInteractionPermissions(interaction);
    await handler.handleButtonInteraction(interaction);
    return interaction;
  }

  function expectModeratorClose(
    userModerationService: ReturnType<typeof getContext>['userModerationService'],
    moderator: User
  ) {
    expect(userModerationService.closeCaseNoAction).toHaveBeenCalledWith(
      expect.objectContaining({ members: expect.any(Object) }),
      'user-1',
      moderator,
      'Closed with no action by moderator.'
    );
  }

  it('opens a case from the native Open Case modal reason', async () => {
    const { securityActionService } = getContext();

    securityActionService.openAdminCase.mockResolvedValueOnce({
      opened: true,
      caseRoleAttempted: true,
      caseRoleActive: true,
    });
    const handler = createHandler();
    const interaction = {
      customId: buildOpenCaseContextModalCustomId('user-2'),
      guildId: 'guild-1',
      user: { id: 'admin-1' },
      memberPermissions: { has: jest.fn().mockReturnValue(true) },
      fields: {
        getTextInputValue: jest.fn(() => 'manual review'),
      },
      deferred: false,
      replied: false,
      deferReply: jest.fn().mockImplementation(async () => {
        interaction.deferred = true;
      }),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect(interaction.fields.getTextInputValue).toHaveBeenCalledWith(
      OPEN_CASE_CONTEXT_REASON_FIELD_ID
    );
    expect(securityActionService.openAdminCase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-2' }),
      interaction.user,
      {
        action: 'open_case',
        reason: 'manual review',
      }
    );
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Opened a case for test-user#0001 and applied the case role.',
      allowedMentions: { parse: [] },
    });
  });

  it('opens a case from the native Open Case message modal with source metadata', async () => {
    const { securityActionService, client } = getContext();

    securityActionService.openAdminCase.mockResolvedValueOnce({
      opened: true,
      caseRoleAttempted: true,
      caseRoleActive: true,
    });
    const sourceMessage = {
      id: 'message-1',
      guildId: 'guild-1',
      author: { id: 'user-2' },
      channelId: 'channel-1',
      url: 'https://discord.com/channels/guild-1/channel-1/message-1',
    } as Message;
    const sourceFetch = jest.fn().mockResolvedValue(sourceMessage);
    Object.assign(client, {
      channels: {
        fetch: jest.fn().mockResolvedValue({
          messages: {
            fetch: sourceFetch,
          },
        }),
      },
    });
    const handler = createHandler();
    const interaction = {
      customId: buildOpenCaseMessageContextModalCustomId('user-2', 'channel-1', 'message-1'),
      guildId: 'guild-1',
      user: { id: 'admin-1' },
      memberPermissions: { has: jest.fn().mockReturnValue(true) },
      fields: {
        getTextInputValue: jest.fn(() => 'message review'),
      },
      deferred: false,
      replied: false,
      deferReply: jest.fn().mockImplementation(async () => {
        interaction.deferred = true;
      }),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect((client as any).channels.fetch).toHaveBeenCalledWith('channel-1');
    expect(sourceFetch).toHaveBeenCalledWith('message-1');
    expect(securityActionService.openAdminCase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-2' }),
      interaction.user,
      {
        action: 'open_case',
        reason: 'message review',
        metadata: {
          source: 'message_context_case',
          source_channel_id: 'channel-1',
          source_message_id: 'message-1',
        },
        sourceMessage,
      }
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Opened a case for test-user#0001 and applied the case role.',
      allowedMentions: { parse: [] },
    });
  });

  it('rejects native Open Case modal submits without administrator permission', async () => {
    const { securityActionService } = getContext();

    const handler = createHandler();
    const interaction = {
      customId: buildOpenCaseContextModalCustomId('user-2'),
      guildId: 'guild-1',
      user: { id: 'member-1' },
      memberPermissions: { has: jest.fn().mockReturnValue(false) },
      fields: {
        getTextInputValue: jest.fn(),
      },
      deferred: false,
      replied: false,
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect(interaction.fields.getTextInputValue).not.toHaveBeenCalled();
    expect(securityActionService.openAdminCase).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'You need Moderate Members permission to open a case.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('routes report intake admin action buttons to the report handler', async () => {
    const { client } = getContext();

    const staffMember = withModerationPermission(buildMember('guild-1', 'staff-1'));
    (client.guilds.fetch as jest.Mock).mockResolvedValueOnce({
      id: 'guild-1',
      roles: { fetch: jest.fn().mockResolvedValue(undefined) },
      members: { fetch: jest.fn().mockResolvedValue(staffMember) },
    });
    const reportIntakeService = {
      findIntakeById: jest.fn().mockResolvedValue({
        id: 'intake-1',
        server_id: 'guild-1',
        reporter_id: 'reporter-1',
        thread_id: 'report-thread-1',
        status: ReportIntakeStatus.COLLECTING_EVIDENCE,
        summary: null,
        confirmed_target_user_id: null,
        created_at: null,
        updated_at: null,
        closed_at: null,
        metadata: null,
      }),
    };
    const handler = createHandler({ reportIntakeService: reportIntakeService as any });
    const interaction = buildInteraction(
      buildReportIntakeAdminActionsCustomId('intake-1'),
      'guild-1',
      {
        id: 'staff-1',
      } as User
    );
    (interaction as any).channel = {
      id: 'report-thread-1',
      isThread: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue(undefined),
    };
    (interaction as any).channelId = 'report-thread-1';

    await handler.handleButtonInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      reportIntakeService.findIntakeById.mock.invocationCallOrder[0]
    );
    expect(reportIntakeService.findIntakeById).toHaveBeenCalledWith('intake-1');
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Admin actions for report intake `intake-1`.'),
      })
    );
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it('handles verify button by calling UserModerationService', async () => {
    const { userModerationService } = getContext();

    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:confirm_verify:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.verifyUser).toHaveBeenCalledTimes(1);
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'User <@user-1> has been verified and can now access the server.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('verifies the user when role gate preview fails', async () => {
    const { userModerationService } = getContext();

    const roleGateService = unavailableRoleGate();
    const handler = createHandler({ roleGateService });
    const interaction = buildInteraction('admin_actions:confirm_verify:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(roleGateService.previewResolution).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(userModerationService.verifyUser).toHaveBeenCalledTimes(1);
    expect(roleGateService.applyResolution).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'User <@user-1> has been verified and can now access the server.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('maps legacy restrict-user case action to repair', async () => {
    const { verificationEventRepository, securityActionService, notificationManager } =
      getContext();

    const activeCase = buildVerificationEvent('ver-restrict', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(activeCase);
    verificationEventRepository.findById.mockResolvedValue(activeCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([activeCase]);
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_restrict_user:case:user-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    Object.assign(interaction, { message: { id: activeCase.notification_message_id } });
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.repairActiveCase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(notificationManager.updateNotificationButtons).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Repaired active verification case for test-user#0001.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([
    ['restrict_user-1', 'Repair the active verification case for <@user-1>?'],
    [
      'close_user-1',
      'Close pending verification cases for <@user-1> without verifying or banning them? The case role will be removed.',
    ],
  ])('opens an ephemeral confirmation for persistent %s button', async (customId, message) => {
    const handler = createHandler();
    const interaction = buildInteraction(customId, 'guild-1', { id: 'admin-1' } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: message, flags: MessageFlags.Ephemeral })
    );
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it('maps legacy lift-restriction case action to close no-action', async () => {
    const {
      verificationEventRepository,
      userModerationService,
      securityActionService,
      notificationManager,
    } = getContext();

    const activeCase = buildVerificationEvent('ver-lift', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(activeCase);
    verificationEventRepository.findById.mockResolvedValue(activeCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([activeCase]);
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_lift_restriction:case:user-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    Object.assign(interaction, { message: { id: activeCase.notification_message_id } });
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expectModeratorClose(userModerationService, interaction.user);
    expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
    expect(notificationManager.updateNotificationButtons).not.toHaveBeenCalled();
    expectCaseClosedReply(interaction);
  });

  it('handles close-no-action button by calling UserModerationService', async () => {
    const { userModerationService } = getContext();

    const handler = createHandler();
    const interaction = await submitCloseCase(handler);

    expectModeratorClose(userModerationService, interaction.user);
    expectCaseClosedReply(interaction);
  });

  it('rejects a stale close-no-action confirmation for an account quarantine', async () => {
    const { verificationEventRepository, userModerationService } = getContext();

    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue({
      ...buildVerificationEvent('ver-parked', 'user-1'),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
    });
    const handler = createHandler();
    const interaction = await submitCloseCase(handler);

    expect(userModerationService.closeCaseNoAction).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content:
        'An account quarantine can only be released with Verify User, Kick User, or Ban User.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('closes with no action when role gate preview fails', async () => {
    const { userModerationService } = getContext();

    const roleGateService = unavailableRoleGate();
    const handler = createHandler({ roleGateService });
    const interaction = await submitCloseCase(handler);

    expect(roleGateService.previewResolution).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expectModeratorClose(userModerationService, interaction.user);
    expect(roleGateService.applyResolution).not.toHaveBeenCalled();
    expectCaseClosedReply(interaction);
  });

  it('does not apply role gate cleanup when close-no-action finds no pending case', async () => {
    const { userModerationService } = getContext();

    userModerationService.closeCaseNoAction.mockResolvedValue(0);
    const roleGateService = {
      previewResolution: jest.fn().mockResolvedValue({ enabled: true }),
      formatResolutionConfirmation: jest.fn().mockReturnValue(null),
      applyResolution: jest.fn().mockResolvedValue({ applied: true }),
    } as unknown as jest.Mocked<IRoleGateService>;
    const handler = createHandler({ roleGateService });
    const interaction = await submitCloseCase(handler);

    expect(roleGateService.previewResolution).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(roleGateService.applyResolution).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'No pending verification cases remain for <@user-1>.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('opens the confirmation modal when role gate preview fails', async () => {
    const roleGateService = {
      previewResolution: jest.fn().mockRejectedValue(new Error('role gate unavailable')),
      formatResolutionConfirmation: jest.fn().mockReturnValue('Role gate should not render'),
      applyResolution: jest.fn().mockResolvedValue({ applied: true }),
    } as unknown as jest.Mocked<IRoleGateService>;
    const handler = createHandler({ roleGateService });
    const interaction = buildInteraction('close_user-1', 'guild-1', { id: 'admin-1' } as User);
    Object.assign(interaction, {
      guild: {
        members: {
          fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')),
        },
      },
    });
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(roleGateService.previewResolution).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(roleGateService.formatResolutionConfirmation).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Close pending verification cases for <@user-1> without verifying or banning them? The case role will be removed.',
        flags: MessageFlags.Ephemeral,
      })
    );
  });
});
