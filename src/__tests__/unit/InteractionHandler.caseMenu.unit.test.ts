import { MessageFlags, User } from 'discord.js';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  DetectionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { buildAdminActionCustomId } from '../../utils/adminActionCustomIds';
import {
  buildVerificationEvent,
  buildInteraction,
  grantOnlyModerationPermission,
  grantOnlyKickMembersPermission,
  grantInteractionPermissions,
  buildMember,
  buildNoIssueSetupDiagnosticsService,
  grantOnlyBanMembersPermission,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

function observedActionMenu() {
  return buildInteraction('admin_actions:m:o:user-1:det-1', 'guild-1', {
    id: 'admin-1',
  } as User);
}

function pendingThreadlessCase() {
  return {
    id: 'ver-1',
    server_id: 'guild-1',
    user_id: 'user-1',
    detection_event_id: null,
    thread_id: null,
    private_evidence_thread_id: null,
    notification_channel_id: null,
    notification_message_id: 'message-1',
    status: VerificationStatus.PENDING,
    case_revision: 0,
    created_at: new Date(),
    updated_at: new Date(),
    resolved_at: null,
    resolved_by: null,
    notes: null,
    metadata: null,
  };
}

function setActiveCase(
  verificationEventRepository: ReturnType<
    ReturnType<typeof setupInteractions>['getContext']
  >['verificationEventRepository'],
  verificationEvent: VerificationEvent
) {
  verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
  verificationEventRepository.findById.mockResolvedValue(verificationEvent);
  verificationEventRepository.findByUserAndServer.mockResolvedValue([verificationEvent]);
}

function guildWithoutBan() {
  return {
    bans: { fetch: jest.fn().mockRejectedValue({ code: 10026 }) },
    members: {
      me: { permissions: { has: jest.fn().mockReturnValue(true) } },
      fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
      fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'admin-1')),
    },
  };
}

function actionButtons(response: { components: { toJSON(): { components: any[] } }[] }) {
  return response.components.flatMap((row) => row.toJSON().components);
}

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler, enableModeratorBanActions } = setupInteractions();

  async function openCaseMenu(
    verificationEvent: VerificationEvent,
    grant: typeof grantInteractionPermissions
  ) {
    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:menu:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grant(interaction);
    Object.assign(interaction, {
      message: { id: verificationEvent.notification_message_id },
      channelId: 'admin-text-channel',
    });
    await handler.handleButtonInteraction(interaction);
    const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
    const renderedComponents = JSON.stringify(reply.components);
    return { reply, renderedComponents };
  }

  async function openDepartedCaseMenu(verificationEvent: VerificationEvent) {
    const { verificationEventRepository, client } = getContext();
    setActiveCase(verificationEventRepository, verificationEvent);
    (client.guilds.fetch as jest.Mock).mockResolvedValue(guildWithoutBan());
    const { reply, renderedComponents } = await openCaseMenu(
      verificationEvent,
      grantInteractionPermissions
    );
    expect(reply.content).toContain('Membership: left or removed');
    expect(renderedComponents).toContain('Ban by ID');
    return renderedComponents;
  }

  it('warns about an unconfirmed restriction from the linked case menu', async () => {
    const { verificationEventRepository, userModerationService } = getContext();

    const event = {
      ...buildVerificationEvent('ver-1', 'user-1'),
      metadata: { trap_check_hold: { effect: 'held', reason: 'trap_compensation_failed' } },
    };
    verificationEventRepository.findById.mockResolvedValue(event);
    const interaction = buildInteraction(
      buildAdminActionCustomId('menu', 'case', 'user-1', undefined, 'ver-1'),
      'guild-1',
      { id: 'admin-2' } as User
    );
    grantOnlyModerationPermission(interaction);

    await createHandler().handleButtonInteraction(interaction);

    const response = (interaction.reply as jest.Mock).mock.calls[0][0];
    expect(response.content).toContain('Restriction unconfirmed.');
    expect(response.content).toMatch(/access now.*restrictions/i);
    expect(response.content).not.toContain('Case role: applied');
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expect(userModerationService.verifyUser).not.toHaveBeenCalled();
  });

  it('shows case kick action to kick-only moderators by default', async () => {
    const { verificationEventRepository } = getContext();

    const activeCase = buildVerificationEvent('ver-1', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(activeCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([activeCase]);
    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:m:c:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyKickMembersPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    const response = (interaction.reply as jest.Mock).mock.calls[0][0] as any;
    const buttons = actionButtons(response);
    expect(buttons.map((button: { label?: string }) => button.label)).toEqual(['Kick User']);
  });

  it('shows observed admin actions with a resolved display label and no confirmation copy', async () => {
    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
    delete process.env.NEXT_PUBLIC_APP_URL;
    const handler = createHandler();
    const interaction = observedActionMenu();
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    const response = (interaction.reply as jest.Mock).mock.calls[0][0] as any;
    expect(response.content).toContain('Admin actions for observed alert on test-user (user-1).');
    expect(response.content).not.toContain('Mutating actions require a confirmation step');
    const buttons = actionButtons(response);
    expect(
      buttons.find((button: { label?: string }) => button.label === 'Web Queue')
    ).toMatchObject({
      url: 'https://drasilbot.com/admin/guild/guild-1/inbox',
    });
  });

  it('labels report-sourced observed admin actions as Close Report', async () => {
    const detectionEventsRepository = {
      findById: jest.fn().mockResolvedValue({
        id: 'det-1',
        server_id: 'guild-1',
        user_id: 'user-1',
        detection_type: DetectionType.USER_REPORT,
      }),
    };
    const handler = createHandler({ detectionEventsRepository: detectionEventsRepository as any });
    const interaction = observedActionMenu();
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    const response = (interaction.reply as jest.Mock).mock.calls[0][0] as any;
    const buttons = actionButtons(response);
    expect(buttons.map((button: { label?: string }) => button.label)).toContain('Close Report');
    expect(buttons.map((button: { label?: string }) => button.label)).not.toContain(
      'Dismiss Alert'
    );
  });

  it('shows a confirmation modal for the ban button', async () => {
    const { userModerationService } = getContext();

    enableModeratorBanActions();
    const handler = createHandler();
    const interaction = buildInteraction('ban_user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = (interaction.showModal as jest.Mock).mock.calls[0][0] as any;
    expect(modal.toJSON().components[0].content).toMatch(/can’t rejoin until the ban is lifted/i);
    expect(modal.toJSON().components[0].content).toContain('user-1');
    expect(modal.toJSON().components[0].content).toContain('guild-1');
    expect(JSON.stringify(modal.toJSON())).toContain('Reason (optional)');
  });

  it('shows sync existing ban to a Ban Members moderator when a pending case user is already banned', async () => {
    const { verificationEventRepository, client } = getContext();

    const verificationEvent: VerificationEvent = pendingThreadlessCase();
    setActiveCase(verificationEventRepository, verificationEvent);
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      bans: { fetch: jest.fn().mockResolvedValue({ user: { id: 'user-1' } }) },
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
        fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'admin-1')),
      },
    });

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:menu:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyBanMembersPermission(interaction);

    Object.assign(interaction, {
      message: { id: verificationEvent.notification_message_id },
      channelId: 'admin-text-channel',
    });
    await handler.handleButtonInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Discord already shows this user as banned'),
        components: expect.any(Array),
        flags: MessageFlags.Ephemeral,
      })
    );
    const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
    expect(JSON.stringify(reply.components)).toContain('Sync Existing Ban');
    expect(JSON.stringify(reply.components)).not.toContain('Ban User');
  });

  it('syncs pending cases for an already-banned user after confirmation', async () => {
    const { userModerationService } = getContext();

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:confirm_sync_ban:case:user-1', 'guild-1', {
      id: 'ban-mod-1',
    } as User);
    grantOnlyBanMembersPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.syncAlreadyBannedUser).toHaveBeenCalledWith(
      expect.any(Object),
      'user-1',
      interaction.user
    );
    expect(interaction.followUp).toHaveBeenCalledWith({
      content:
        'Synced 1 pending verification case for <@user-1> to banned because Discord already has an existing ban.',
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('shows ban-by-id and close actions for a departed pending case', async () => {
    const verificationEvent = {
      ...buildVerificationEvent('ver-left', 'user-1'),
      metadata: { membership_state: 'left_or_removed' },
    };
    const renderedComponents = await openDepartedCaseMenu(verificationEvent);
    expect(renderedComponents).toContain('Close No Action');
    expect(renderedComponents).not.toContain('Verify User');
    expect(renderedComponents).not.toContain('Restrict User');
  });

  it('does not offer close-no-action for a departed incomplete account quarantine', async () => {
    const verificationEvent = {
      ...buildVerificationEvent('ver-left-compromised', 'user-1'),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
      metadata: { membership_state: 'left_or_removed' },
    };
    const renderedComponents = await openDepartedCaseMenu(verificationEvent);
    expect(renderedComponents).not.toContain('Close No Action');
    expect(renderedComponents).not.toContain('Verify User');
  });

  it('does not offer close-no-action or repair for a parked account quarantine', async () => {
    const { verificationEventRepository } = getContext();

    const verificationEvent = {
      ...buildVerificationEvent('ver-parked', 'user-1'),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
    };
    setActiveCase(verificationEventRepository, verificationEvent);
    const { renderedComponents } = await openCaseMenu(
      verificationEvent,
      grantOnlyModerationPermission
    );
    expect(renderedComponents).toContain('Verify User');
    expect(renderedComponents).not.toContain('Close No Action');
    expect(renderedComponents).not.toContain('Repair Active Case');
    expect(renderedComponents).not.toContain('Create Thread');
  });

  it('does not offer close-no-action for an incomplete account quarantine', async () => {
    const { verificationEventRepository } = getContext();

    const verificationEvent = {
      ...buildVerificationEvent('ver-incomplete', 'user-1'),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
    };
    setActiveCase(verificationEventRepository, verificationEvent);
    const { renderedComponents } = await openCaseMenu(
      verificationEvent,
      grantOnlyModerationPermission
    );
    expect(renderedComponents).toContain('Verify User');
    expect(renderedComponents).toContain('Repair Active Case');
    expect(renderedComponents).not.toContain('Close No Action');
  });

  it('handles thread button and creates a verification thread', async () => {
    const { verificationEventRepository, securityActionService } = getContext();

    const verificationEvent: VerificationEvent = pendingThreadlessCase();
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);

    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:confirm_thread:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.repairActiveCase).toHaveBeenCalledTimes(1);
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Created verification thread: https://discord.com/channels/guild-1/thread-1',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('handles reopen button by calling SecurityActionService', async () => {
    const { verificationEventRepository, securityActionService } = getContext();

    const verificationEvent: VerificationEvent = {
      id: 'ver-1',
      server_id: 'guild-1',
      user_id: 'user-1',
      detection_event_id: null,
      thread_id: null,
      private_evidence_thread_id: null,
      notification_channel_id: null,
      notification_message_id: 'message-1',
      status: VerificationStatus.VERIFIED,
      case_revision: 0,
      created_at: new Date(),
      updated_at: new Date(),
      resolved_at: new Date(),
      resolved_by: 'admin-1',
      notes: null,
      metadata: null,
    };
    verificationEventRepository.findByUserAndServer.mockResolvedValue([verificationEvent]);

    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:confirm_reopen:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    Object.assign(interaction, { message: { id: verificationEvent.notification_message_id } });
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(null);
    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.reopenVerification).toHaveBeenCalledWith(
      verificationEvent,
      interaction.user
    );
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Verification for <@user-1> has been reopened. The case role has been reapplied.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('handles history button for members with moderation permissions', async () => {
    const { verificationEventRepository } = getContext();

    verificationEventRepository.findByUserAndServer.mockResolvedValue([]);

    const handler = createHandler();
    const interaction = buildInteraction('history_user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(verificationEventRepository.findByUserAndServer).toHaveBeenCalledWith(
      'user-1',
      'guild-1'
    );
    expect(interaction.editReply).toHaveBeenCalled();
  });
});
