import { MessageFlags, ModalSubmitInteraction, User } from 'discord.js';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
} from '../../repositories/types';
import { buildAdminActionCustomId } from '../../utils/adminActionCustomIds';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';
import {
  buildVerificationEvent,
  buildInteraction,
  grantOnlyModerationPermission,
  buildMember,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupInteractions();

  it.each([
    { captcha_mode: 'manual' as const },
    { captcha_method: 'none' as const, captcha_mode: 'suspicious_join' as const },
  ])('binds CAPTCHA controls to the selected case while disabled=%j', async (settings) => {
    const { verificationEventRepository, configService } = getContext();

    const selectedCase = {
      ...buildVerificationEvent('ver-selected', 'user-1'),
      captcha_challenges:
        settings.captcha_method === 'none'
          ? {
              id: 'challenge-1',
              generation: 1,
              status: CaptchaChallengeStatus.PENDING,
              request_source: CaptchaChallengeRequestSource.MODERATOR,
              pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
              delivered_at: null,
              delivery_error_code: null,
            }
          : null,
    };
    const newestCase = buildVerificationEvent('ver-newest', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(newestCase);
    verificationEventRepository.findById.mockResolvedValue(selectedCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([newestCase, selectedCase]);
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings,
    });
    const captchaChallengeService = {
      findByCaseId: jest.fn(),
    } as unknown as ICaptchaChallengeService;
    const handler = createHandler({ captchaChallengeService });
    const interaction = buildInteraction(
      buildAdminActionCustomId('menu', 'case', 'user-1', undefined, 'ver-selected'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(verificationEventRepository.findById).toHaveBeenCalledWith('ver-selected', {
      includeReviewCheck: true,
    });
    expect(captchaChallengeService.findByCaseId).not.toHaveBeenCalled();
    const response = (interaction.reply as jest.Mock).mock.calls[0][0];
    expect(response.content).toContain('Case role: applied while this case is open.');
    const buttons = response.components.flatMap(
      (row: { toJSON(): { components: any[] } }) => row.toJSON().components
    );
    if (settings.captcha_method === 'none') {
      expect(buttons.map((button: { label?: string }) => button.label)).not.toContain(
        'Challenge User'
      );
      expect(buttons.map((button: { label?: string }) => button.label)).not.toContain(
        'Retry Security Check'
      );
      expect(buttons.map((button: { label?: string }) => button.label)).toContain(
        'Continue Without Check...'
      );
    } else {
      expect(
        buttons.find((button: { label?: string }) => button.label === 'Challenge User')?.custom_id
      ).toBe('admin_actions:cp:c:user-1:_:ver-selected');
    }
  });

  it('refuses a confirmed CAPTCHA action when the target has left the server', async () => {
    const { client } = getContext();

    const requestChallenge = jest.fn();
    const captchaChallengeService = { requestChallenge } as any;
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockRejectedValue(new Error('Unknown Member')),
      },
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const handler = createHandler({ captchaChallengeService });
    const interaction = buildInteraction(
      buildAdminActionCustomId('confirm_captcha', 'case', 'user-1', undefined, 'ver-1'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(requestChallenge).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'The target is no longer a member of this server.',
      flags: MessageFlags.Ephemeral,
    });
    consoleError.mockRestore();
  });

  it('submits the challenge identity carried by a confirmed CAPTCHA retry', async () => {
    const { configService, client } = getContext();

    const challengeId = '11111111-1111-4111-8111-111111111111';
    const requestChallenge = jest.fn().mockResolvedValue({
      challenge: { id: challengeId, generation: 5 },
      delivered: true,
    });
    configService.getServerConfig.mockResolvedValue({
      settings: { captcha_mode: 'manual' },
    } as any);
    const captchaChallengeService = {
      findByCaseId: jest.fn().mockResolvedValue({
        id: challengeId,
        generation: 4,
        server_id: 'guild-1',
        user_id: 'user-1',
        verification_event_id: 'ver-1',
        status: 'failed',
        case_revision_at_issue: 2,
      }),
      findById: jest.fn().mockResolvedValue({
        id: challengeId,
        generation: 4,
        server_id: 'guild-1',
        user_id: 'user-1',
        verification_event_id: 'ver-1',
      }),
      requestChallenge,
    } as any;
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
    });
    const handler = createHandler({ captchaChallengeService });
    const interaction = buildInteraction(
      buildAdminActionCustomId(
        'confirm_captcha_retry',
        'case',
        'user-1',
        undefined,
        undefined,
        undefined,
        challengeId,
        4
      ),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(captchaChallengeService.findById).toHaveBeenCalledWith(challengeId);
    expect(requestChallenge).toHaveBeenCalledWith({
      expectedChallengeId: challengeId,
      expectedGeneration: 4,
      requestedBy: 'admin-1',
      requestSource: 'moderator',
      retry: true,
      verificationEventId: 'ver-1',
    });
  });

  it('binds the CAPTCHA bypass modal to the displayed challenge generation', async () => {
    const captchaChallengeService = {
      findByCaseId: jest.fn().mockResolvedValue({
        generation: 2,
        id: '11111111-1111-4111-8111-111111111111',
      }),
    } as any;
    const handler = createHandler({ captchaChallengeService });
    const interaction = buildInteraction(
      buildAdminActionCustomId('captcha_bypass', 'case', 'user-1', undefined, 'ver-1'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(captchaChallengeService.findByCaseId).toHaveBeenCalledWith('ver-1');
    const modal = (interaction.showModal as jest.Mock).mock.calls[0][0];
    expect(modal.toJSON().custom_id).toBe(
      'captcha:bypass:ver-1:11111111-1111-4111-8111-111111111111:2'
    );
  });

  it('submits the challenge identity carried by the CAPTCHA bypass modal', async () => {
    const { verificationEventRepository } = getContext();

    const bypassChallenge = jest.fn().mockResolvedValue({
      generation: 2,
      id: '11111111-1111-4111-8111-111111111111',
    });
    const captchaChallengeService = {
      bypassChallenge,
      findByCaseId: jest.fn().mockResolvedValue({
        id: '11111111-1111-4111-8111-111111111111',
        generation: 2,
        server_id: 'guild-1',
        user_id: 'user-1',
        verification_event_id: 'ver-1',
        status: 'pending',
        case_revision_at_issue: 2,
      }),
    } as any;
    verificationEventRepository.findById.mockResolvedValue(
      buildVerificationEvent('ver-1', 'user-1')
    );
    const handler = createHandler({ captchaChallengeService });
    const interaction = {
      customId: 'captcha:bypass:ver-1:11111111-1111-4111-8111-111111111111:2',
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn().mockReturnValue('  Reviewed manually.  '),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;
    grantOnlyModerationPermission(interaction);

    await handler.handleModalSubmit(interaction);

    expect(bypassChallenge).toHaveBeenCalledWith({
      expectedChallengeId: '11111111-1111-4111-8111-111111111111',
      expectedGeneration: 2,
      moderatorId: 'admin-1',
      reason: 'Reviewed manually.',
      verificationEventId: 'ver-1',
    });
  });
});
