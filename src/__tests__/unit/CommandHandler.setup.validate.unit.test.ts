import { MessageFlags } from 'discord.js';
import { buildHandler, adminChannelPrivacyWarnings, adminGuild } from './commandHandlerTestHarness';
import { setupDiagnostics } from '../fakes/setupDiagnostics';
import { validateCommand } from './setupCommandFixtures';

describe('CommandHandler setup commands (unit)', () => {
  it('handles /config validate', async () => {
    const validateGuildSetup = jest.fn().mockResolvedValue(
      setupDiagnostics([
        {
          severity: 'error',
          code: 'case-role-missing',
          message: 'Case role is not configured.',
        },
        {
          severity: 'warning',
          code: 'guild-view-audit-log',
          message: 'Drasil is missing View Audit Log.',
        },
      ])
    );
    const { handler, setupDiagnosticsService } = buildHandler({ validateGuildSetup });

    const guild = adminGuild() as any;
    const interaction = validateCommand(guild);

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(setupDiagnosticsService.validateGuildSetup).toHaveBeenCalledWith(guild);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('[ERROR] Case role is not configured.'),
      allowedMentions: { parse: [] },
    });
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      'Setup validation failed with 1 error(s) and 1 warning(s).'
    );
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      '[WARNING] Drasil is missing View Audit Log.'
    );
    expect(interaction.editReply.mock.calls[0][0].content).toContain('Recommended fix:');
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      'Run `/config setup admin-channel:<moderator-channel>` to repair core setup.'
    );
  });

  it('paginates /config validate without dropping warnings', async () => {
    const privacyWarnings = adminChannelPrivacyWarnings(24);
    const validateGuildSetup = jest.fn().mockResolvedValue(setupDiagnostics(privacyWarnings));
    const { handler } = buildHandler({ validateGuildSetup });
    const guild = adminGuild() as any;
    const interaction = {
      ...validateCommand(guild),
      followUp: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleSlashCommand(interaction);

    expect(interaction.followUp).toHaveBeenCalled();
    const responsePages = [
      interaction.editReply.mock.calls[0][0],
      ...interaction.followUp.mock.calls.map(([payload]: [Record<string, unknown>]) => payload),
    ];
    expect(responsePages.every((payload) => String(payload.content).length <= 1900)).toBe(true);
    expect(responsePages.slice(1)).toEqual(
      expect.arrayContaining([expect.objectContaining({ flags: MessageFlags.Ephemeral })])
    );
    const combinedContent = responsePages.map((payload) => payload.content).join('\n');
    for (let index = 0; index < privacyWarnings.length; index += 1) {
      expect(combinedContent).toContain(`<@&ordinary-role-${index}>`);
    }
  });

  it('passes /config validate with specific privacy warnings and no setup instructions', async () => {
    const validateGuildSetup = jest.fn().mockResolvedValue(
      setupDiagnostics([
        {
          severity: 'warning',
          code: 'admin-channel-non-moderator-view',
          message:
            'Privacy: Admin notification channel <#admin-channel-1> grants View Channel to <@&ordinary-role>. Members of that role may be able to see moderation alerts and evidence.',
        },
      ])
    );
    const { handler } = buildHandler({ validateGuildSetup });
    const guild = adminGuild() as any;
    const interaction = validateCommand(guild);

    await handler.handleSlashCommand(interaction);

    const content = interaction.editReply.mock.calls[0][0].content;
    expect(content).toContain('Setup validation passed with 1 warning(s).');
    expect(content).toContain('Warnings:');
    expect(content).toContain(
      '[WARNING] Privacy: Admin notification channel <#admin-channel-1> grants View Channel to <@&ordinary-role>.'
    );
    expect(content).not.toContain('Setup validation failed');
    expect(content).not.toContain('Setup incomplete');
    expect(content).not.toContain('Next step:');
    expect(content).not.toContain('rerun `/config validate`');
  });
});
