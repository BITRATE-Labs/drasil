import { ChannelType, type ChatInputCommandInteraction } from 'discord.js';
import type { ServerSettings } from '../../repositories/types';
import {
  buildHandler,
  configurationResponseMocks,
  configRequestDetails,
  type ConfigRequestReaders,
} from './commandHandlerTestHarness';

function configRequest(
  group: string | null,
  subcommand: string,
  readers: ConfigRequestReaders = {}
) {
  return {
    ...configRequestDetails('config-request', group, subcommand, readers),
    reply: jest.fn(),
    ...configurationResponseMocks(),
  } as unknown as ChatInputCommandInteraction;
}

const rows = [
  ['role-gate', 'enable', {}, { role_gate_enabled: true }],
  ['role-quarantine', 'set-mode', { mode: 'on' }, { role_quarantine_mode: 'on' }],
  ['manual-intake', 'disable', {}, { manual_intake_enabled: false }],
  [
    'case-staff',
    'set-routing',
    { mode: 'ping_only' },
    { case_responder_routing_mode: 'ping_only' },
  ],
  ['case-review', 'disable', {}, { case_review_reminders_enabled: false }],
  ['case-review', 'disable-auto-close', {}, { case_auto_dismiss_enabled: false }],
  ['case-review', 'set-auto-close-days', { days: 45 }, { case_auto_dismiss_inactivity_days: 45 }],
  ['report', 'reason-require', {}, { user_report_reason_required: true }],
  ['analytics', 'set-level', { level: 'anonymous' }, { analytics_consent_level: 'anonymous' }],
  ['verification', 'analysis-disable', {}, { verification_ai_thread_analysis_enabled: false }],
  ['detection', 'set-mode', { mode: 'record_only' }, { detection_response_mode: 'record_only' }],
] as const;

test.each(rows)(
  'config %s %s reaches the shared boundary and preserves other settings',
  async (group, subcommand, values, patch) => {
    let settings: ServerSettings = { captcha_mode: 'manual', expected_topics: ['keep'] };
    const options: Record<string, string | number> = values;
    const updateServerSettings = jest.fn(
      async (_guildId: string, changes: Partial<ServerSettings>) => {
        settings = { ...settings, ...changes };
        return { settings };
      }
    );
    const { handler, configService } = buildHandler({
      getServerConfig: jest.fn(async () => ({ settings })),
      updateServerSettings,
    });
    const interaction = configRequest(group, subcommand, {
      getString: (name: string) => {
        const value = options[name];
        return typeof value === 'string' ? value : null;
      },
      getInteger: (name: string) => {
        const value = options[name];
        return typeof value === 'number' ? value : null;
      },
      getChannel: () => ({ id: 'channel', type: ChannelType.GuildText }),
    });
    await handler.handleSlashCommand(interaction);
    expect(updateServerSettings).toHaveBeenCalledWith('guild-1', patch);
    expect(configService.getServerConfig).toHaveBeenCalledWith('guild-1', {
      forceRefresh: true,
      failOnReadError: true,
    });
    expect(settings).toEqual({ captcha_mode: 'manual', expected_topics: ['keep'], ...patch });
  }
);

test('fresh setup authority can reject a config change after the interaction gate succeeds', async () => {
  const { handler, configService } = buildHandler({
    caseAuthority: {
      async loadFresh(guildId, userId) {
        return { guildId, userId, present: true, owner: false, permissions: '0', roleIds: [] };
      },
    },
  });
  const interaction = configRequest('role-gate', 'enable');
  await handler.handleSlashCommand(interaction);
  expect(configService.updateServerSettings).not.toHaveBeenCalled();
  expect(interaction.editReply).toHaveBeenCalledWith(
    expect.objectContaining({
      content: expect.stringContaining('current Administrator permission'),
    })
  );
});

test('bare config set preserves its single column write without an empty settings mutation', async () => {
  const { handler, configService } = buildHandler();
  const interaction = configRequest(null, 'set', {
    getString: (name: string) => (name === 'key' ? 'admin_channel_id' : 'channel'),
  });
  await handler.handleSlashCommand(interaction);
  expect(configService.updateSetupIfUnchanged).toHaveBeenCalledTimes(1);
  expect(configService.updateSetupIfUnchanged).toHaveBeenCalledWith(
    'guild-1',
    undefined,
    expect.objectContaining({
      columns: expect.objectContaining({ admin_channel_id: 'channel' }),
      settings: {},
    })
  );
  expect(configService.updateServerSettings).not.toHaveBeenCalled();
});

test('config case-review view shows the inactivity policy and its warning lead', async () => {
  const { handler } = buildHandler({
    getServerConfig: jest.fn(async () => ({
      settings: { case_auto_dismiss_enabled: false, case_auto_dismiss_inactivity_days: 60 },
    })),
  });
  const interaction = configRequest('case-review', 'view');
  await handler.handleSlashCommand(interaction);
  const { content } = (interaction.reply as jest.Mock).mock.calls[0][0];
  expect(content).toContain('Close inactive cases automatically: `no`');
  expect(content).toContain('Days without activity before a case closes: `60d`');
  expect(content).toContain('Staff are warned 7 days before in the daily moderation reminder.');
});
