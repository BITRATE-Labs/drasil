import { ButtonStyle, ModalSubmitInteraction, User } from 'discord.js';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  RoleQuarantineSnapshotPurpose,
} from '../../repositories/types';
import type { AccountQuarantinePreview } from '../../services/AccountQuarantineService';
import {
  buildVerificationEvent,
  readyAccountQuarantinePreview,
  buildInteraction,
  buildMember,
  buildAccountQuarantineModalCustomId,
  grantOnlyModerationPermission,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

function reportedCompromiseModal(
  handler: Parameters<typeof buildAccountQuarantineModalCustomId>[0],
  verificationEvent: Parameters<typeof buildAccountQuarantineModalCustomId>[1]
) {
  return quarantineModal(buildAccountQuarantineModalCustomId(handler, verificationEvent));
}

function quarantineGuild() {
  return {
    id: 'guild-1',
    members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
  };
}

function quarantineModal(customId: string) {
  return {
    customId,
    guildId: 'guild-1',
    user: { id: 'admin-1' } as User,
    memberPermissions: { has: jest.fn().mockReturnValue(true) },
    fields: { getTextInputValue: jest.fn().mockReturnValue('Reported compromise') },
    deferReply: jest.fn().mockResolvedValue(undefined),
    editReply: jest.fn().mockResolvedValue(undefined),
    reply: jest.fn().mockResolvedValue(undefined),
  } as unknown as ModalSubmitInteraction;
}

function previewWithRole(roleId: string): AccountQuarantinePreview {
  return {
    ...readyAccountQuarantinePreview,
    rolePreview: {
      ...readyAccountQuarantinePreview.rolePreview,
      originalRoleIds: ['role-1', roleId],
      plannedRoleIds: ['role-1', roleId],
    },
  };
}

function changingQuarantinePreview(changedPreview: AccountQuarantinePreview) {
  return {
    preview: jest
      .fn()
      .mockResolvedValueOnce(readyAccountQuarantinePreview)
      .mockResolvedValueOnce(changedPreview),
    quarantine: jest.fn(),
  };
}

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupInteractions();

  function mockActiveQuarantineCase(verificationEvent: ReturnType<typeof buildVerificationEvent>) {
    const { verificationEventRepository } = getContext();
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
  }

  function mockCaseRepair(verificationEventId: string, message: string) {
    const { securityActionService } = getContext();
    securityActionService.repairActiveCase.mockResolvedValue({
      repaired: true,
      notificationReady: true,
      threadCreated: false,
      threadId: 'thread-1',
      verificationEventId,
      userAdded: true,
      promptSent: false,
      promptAlreadyPresent: true,
      message,
    });
  }

  function quarantineSubmission(
    verificationEvent: ReturnType<typeof buildVerificationEvent>,
    accountQuarantineService: { preview: jest.Mock; quarantine: jest.Mock }
  ) {
    const { client } = getContext();
    (client.guilds.fetch as jest.Mock).mockResolvedValue(quarantineGuild());
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
    const interaction = reportedCompromiseModal(handler, verificationEvent);
    return { handler, interaction };
  }

  it.each([true, false])(
    'acknowledges quarantine preview before live reads (update=%s)',
    async (update) => {
      const { verificationEventRepository } = getContext();

      const verificationEvent = buildVerificationEvent('quarantine-responsive', 'user-1');
      mockActiveQuarantineCase(verificationEvent);
      const service = {
        preview: jest.fn().mockResolvedValue(readyAccountQuarantinePreview),
        quarantine: jest.fn(),
      };
      const handler = createHandler({ accountQuarantineService: service as any });
      const interaction = buildInteraction('preview', 'guild-1', { id: 'admin-1' } as User);
      Object.assign(interaction, {
        guild: {
          members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
        },
      });
      await (handler as any).showAdminActionConfirmation(
        interaction,
        {
          surface: 'case',
          action: 'quarantine',
          userId: 'user-1',
          verificationEventId: verificationEvent.id,
        },
        { message: 'Confirm quarantine', label: 'Continue', style: ButtonStyle.Danger },
        { update }
      );
      const acknowledgement = (
        update ? interaction.deferUpdate : interaction.deferReply
      ) as jest.Mock;
      expect(acknowledgement).toHaveBeenCalled();
      expect(acknowledgement.mock.invocationCallOrder[0]).toBeLessThan(
        verificationEventRepository.findActiveByUserAndServer.mock.invocationCallOrder[0]
      );
      expect(interaction.editReply).toHaveBeenCalled();
    }
  );

  it.each(['bound', 'unissued', 'another_actor'])(
    'binds compromised-account quarantine to its runtime preview (%s)',
    async (binding) => {
      const { securityActionService, threadManager } = getContext();

      const verificationEvent = {
        ...buildVerificationEvent('ver-quarantine', 'user-1'),
        thread_id: 'thread-1',
        case_kind: CaseKind.STANDARD,
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
      };
      mockActiveQuarantineCase(verificationEvent);
      mockCaseRepair(verificationEvent.id, 'Active case ready.');
      const accountQuarantineService = {
        preview: jest.fn().mockResolvedValue(readyAccountQuarantinePreview),
        quarantine: jest.fn().mockResolvedValue({
          status: 'parked',
          verificationEvent: {
            ...verificationEvent,
            case_kind: CaseKind.COMPROMISED_ACCOUNT,
            attention_state: CaseAttentionState.PARKED,
            containment_status: CaseContainmentStatus.CONTAINED,
          },
          roleResult: {
            status: 'quarantined',
            mode: 'on',
            purpose: RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
            snapshotId: 'snapshot-1',
            originalRoleIds: [],
            plannedRoleIds: [],
            removedRoleIds: [],
            skippedRoles: [],
            failedRemovals: [],
          },
          lockdown: { plannedActions: [] },
          memberAudit: {
            memberId: 'user-1',
            bypasses: [],
            retainedPrivilegedRoleIds: [],
            retainedAdministratorRoleIds: [],
            unremovablePrivilegeReasons: [],
          },
        }),
      };
      const { handler, interaction } = quarantineSubmission(
        verificationEvent,
        accountQuarantineService
      );

      if (binding === 'unissued') {
        Object.assign(interaction, {
          customId: `verification:qa:user-1:${verificationEvent.id}:${'0'.repeat(20)}`,
        });
      }
      if (binding === 'another_actor')
        Object.assign(interaction, { user: { id: 'another-admin' } });
      await handler.handleModalSubmit(interaction);
      if (binding !== 'bound') {
        expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
        expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
        expect(interaction.editReply).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining('preview is missing') })
        );
        return;
      }

      expect(securityActionService.repairActiveCase).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' })
      );
      expect(accountQuarantineService.quarantine).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        verificationEvent,
        interaction.user,
        'Reported compromise'
      );
      expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('parked the case') })
      );
    }
  );

  it('rejects a quarantine when live containment changes after the modal preview', async () => {
    const { securityActionService } = getContext();

    const verificationEvent = buildVerificationEvent('ver-quarantine-drift', 'user-1');
    mockActiveQuarantineCase(verificationEvent);
    const changedPreview: AccountQuarantinePreview = previewWithRole('late-role');
    const accountQuarantineService = {
      preview: jest.fn().mockResolvedValue(changedPreview),
      quarantine: jest.fn(),
    };
    const { handler, interaction } = quarantineSubmission(
      verificationEvent,
      accountQuarantineService
    );

    await handler.handleModalSubmit(interaction);

    expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('containment state changed'),
    });
  });

  it('rejects a quarantine when case repair changes the previewed containment state', async () => {
    const { securityActionService } = getContext();

    const verificationEvent = buildVerificationEvent('ver-quarantine-repair-drift', 'user-1');
    mockActiveQuarantineCase(verificationEvent);
    mockCaseRepair(verificationEvent.id, 'Active case repaired.');
    const changedPreview: AccountQuarantinePreview = previewWithRole('repaired-role');
    const accountQuarantineService = changingQuarantinePreview(changedPreview);
    const { handler, interaction } = quarantineSubmission(
      verificationEvent,
      accountQuarantineService
    );

    await handler.handleModalSubmit(interaction);

    expect(securityActionService.repairActiveCase).toHaveBeenCalled();
    expect(accountQuarantineService.preview).toHaveBeenCalledTimes(2);
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('containment state changed'),
    });
  });

  it('binds modal submission to the containment preview shown before Continue', async () => {
    const { client, securityActionService } = getContext();

    const verificationEvent = buildVerificationEvent('ver-quarantine-confirmation-drift', 'user-1');
    mockActiveQuarantineCase(verificationEvent);
    const changedPreview: AccountQuarantinePreview = previewWithRole('late-role');
    const accountQuarantineService = changingQuarantinePreview(changedPreview);
    const member = buildMember('guild-1', 'user-1');
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      members: { fetch: jest.fn().mockResolvedValue(member) },
    });
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
    const previewInteraction = buildInteraction('admin_actions:q:c:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    Object.assign(previewInteraction, {
      guild: { members: { fetch: jest.fn().mockResolvedValue(member) } },
    });

    await (handler as any).showAdminActionConfirmation(
      previewInteraction,
      { action: 'quarantine', surface: 'case', userId: 'user-1' },
      { label: 'Continue', message: 'Confirm quarantine', style: ButtonStyle.Danger }
    );

    const previewResponse = (previewInteraction.editReply as jest.Mock).mock.calls[0][0];
    const continueCustomId = previewResponse.components[0].toJSON().components[0].custom_id;
    const continueInteraction = buildInteraction(continueCustomId, 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyModerationPermission(continueInteraction);
    await handler.handleButtonInteraction(continueInteraction);

    expect(accountQuarantineService.preview).toHaveBeenCalledTimes(1);
    const modal = (continueInteraction.showModal as jest.Mock).mock.calls[0][0];
    const submitInteraction = quarantineModal(modal.toJSON().custom_id);

    await handler.handleModalSubmit(submitInteraction);

    expect(accountQuarantineService.preview).toHaveBeenCalledTimes(2);
    expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(submitInteraction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('containment state changed'),
    });
  });

  it('does not offer Continue when the live quarantine preview fails', async () => {
    const { verificationEventRepository } = getContext();

    const accountQuarantineService = {
      preview: jest.fn().mockRejectedValue(new Error('Preview unavailable')),
    };
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
    const interaction = buildInteraction('admin_actions:q:c:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    Object.assign(interaction, {
      guild: { members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) } },
    });
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(
      buildVerificationEvent('ver-preview', 'user-1')
    );

    await (handler as any).showAdminActionConfirmation(
      interaction,
      { action: 'quarantine', surface: 'case', userId: 'user-1' },
      { label: 'Continue', message: 'Confirm quarantine', style: ButtonStyle.Danger }
    );

    const response = (interaction.editReply as jest.Mock).mock.calls[0][0];
    const renderedComponents = JSON.stringify(
      response.components.map((component: { toJSON: () => unknown }) => component.toJSON())
    );
    expect(renderedComponents).toContain('Cancel');
    expect(renderedComponents).not.toContain('Continue');
  });

  it.each([
    {
      prerequisite: 'recovery thread',
      caseId: 'ver-thread-required',
      repairResult: {
        repaired: false,
        threadId: null,
        userAdded: false,
        promptAlreadyPresent: false,
        message: 'Thread unavailable.',
      },
      error: 'usable user verification thread is required',
    },
    {
      prerequisite: 'persistent admin notification',
      caseId: 'ver-notification-required',
      repairResult: {
        repaired: true,
        notificationReady: false,
        threadId: 'thread-ver-notification-required',
        userAdded: true,
        promptAlreadyPresent: true,
        message: 'Thread repaired, but notification unavailable.',
      },
      error: 'usable persistent admin notification is required',
    },
  ])(
    'requires a usable $prerequisite before applying quarantine',
    async ({ caseId, repairResult, error }) => {
      const { securityActionService } = getContext();

      const verificationEvent = buildVerificationEvent(caseId, 'user-1');
      mockActiveQuarantineCase(verificationEvent);
      securityActionService.repairActiveCase.mockResolvedValue({
        threadCreated: false,
        verificationEventId: verificationEvent.id,
        promptSent: false,
        ...repairResult,
      });
      const accountQuarantineService = {
        preview: jest.fn().mockResolvedValue(readyAccountQuarantinePreview),
        quarantine: jest.fn(),
      };
      const { handler, interaction } = quarantineSubmission(
        verificationEvent,
        accountQuarantineService
      );

      await handler.handleModalSubmit(interaction);

      expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: expect.stringContaining(error),
      });
    }
  );

  it('bounds a large compromised-account preview to Discord message limits', async () => {
    const verificationEvent = buildVerificationEvent('ver-quarantine-preview', 'user-1');
    mockActiveQuarantineCase(verificationEvent);
    const member = buildMember('guild-1', 'user-1');
    const accountQuarantineService = {
      preview: jest.fn().mockResolvedValue({
        canContain: false,
        rolePreview: {
          plannedRoleIds: [],
          privilegedRoleIds: [],
          skippedRoles: Array.from({ length: 100 }, (_, index) => ({
            role_id: `role-${index}`,
            reason: `managed role with a long blocker reason ${index}`,
          })),
        },
        memberAudit: { bypasses: [], unremovablePrivilegeReasons: [] },
        lockdown: { plannedActions: [] },
      }),
    };
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });

    const preview = await (handler as any).buildAccountQuarantineConfirmationMessage(
      {
        id: 'preview-interaction',
        user: { id: 'admin-1' },
        guildId: 'guild-1',
        guild: { members: { fetch: jest.fn().mockResolvedValue(member) } },
      },
      { userId: 'user-1' },
      'Confirm quarantine'
    );

    expect(preview.message.length).toBeLessThanOrEqual(1900);
    expect(preview.message).toContain('truncated');
    expect(preview.message).toContain('Roles Drasil cannot remove: 100');
    expect(preview.verificationEventId).toBe(verificationEvent.id);
  });
});
