import { REPORT_INTAKE_CONFIRMED_RESPONSE_MODE_SETTING_KEY } from '../../utils/reportIntakeSettings';
import {
  USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY,
  USER_REPORT_REASON_REQUIRED_SETTING_KEY,
} from '../../utils/userReportSettings';
import { adminGuild, buildHandler, configurationCommand } from './commandHandlerTestHarness';

describe('CommandHandler report config commands (unit)', () => {
  it.each([
    {
      command: 'reason-require',
      readers: () => ({}),
      expected: { [USER_REPORT_REASON_REQUIRED_SETTING_KEY]: true },
      reply: 'Report reason required: `yes`',
    },
    {
      command: 'external-reports',
      readers: () => ({ getString: jest.fn().mockReturnValue('notify_only') }),
      expected: { [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'notify_only' },
      reply: 'External reports: `notify_only`',
    },
    {
      command: 'intake-confirmed-response',
      readers: () => ({ getString: jest.fn().mockReturnValue('kick') }),
      expected: { [REPORT_INTAKE_CONFIRMED_RESPONSE_MODE_SETTING_KEY]: 'kick' },
      reply: 'Confirmed report intake response: `kick`',
    },
    {
      command: 'ai-set-max-images',
      readers: () => ({ getInteger: jest.fn().mockReturnValue(6) }),
      expected: { report_ai_max_images: 6 },
      reply: 'Max images: `6`',
    },
    {
      command: 'ai-set-max-image-mb',
      readers: () => ({ getInteger: jest.fn().mockReturnValue(15) }),
      expected: { report_ai_max_image_bytes: 15 * 1024 * 1024 },
      reply: 'Max image size: `15 MB`',
    },
  ])('handles /config report $command', async ({ command, readers, expected, reply }) => {
    const updateServerSettings = jest.fn().mockResolvedValue({ settings: { ...expected } });
    const { handler, configService } = buildHandler({ updateServerSettings });
    const interaction = configurationCommand(adminGuild(), 'report', command, readers());

    await handler.handleSlashCommand(interaction);

    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', expected);
    expect(interaction.editReply).toHaveBeenCalledWith({ content: expect.stringContaining(reply) });
  });
});
