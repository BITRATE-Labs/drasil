import { PermissionFlagsBits } from 'discord.js';
import { buildHandler } from './commandHandlerTestHarness';
import { handleSlashCommandConfirmationButton } from '../../utils/slashCommandConfirmations';

function arrange() {
  const getServerConfig = jest.fn().mockResolvedValue({ settings: {} });
  const target = { id: 'user-1', tag: 'target#0001' };
  const guild: any = {
    id: 'guild-1',
    name: 'Fictional Server',
    client: { user: { id: 'bot-1' } },
    members: {
      me: { permissions: { has: () => true } },
      fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
      fetch: jest.fn().mockResolvedValue(null),
    },
  };
  const client = {
    guilds: { fetch: async () => guild },
    users: { fetch: async () => ({ id: 'moderator-1' }) },
  };
  const fixture = buildHandler({ getServerConfig, client });
  const interaction = {
    id: 'slash-1',
    commandName: 'ban',
    guildId: guild.id,
    guild,
    user: { id: 'moderator-1' },
    memberPermissions: { has: (bit: bigint) => bit === PermissionFlagsBits.BanMembers },
    options: { getUser: () => target, getString: () => null, getMember: () => null },
    deferred: false,
    deferReply: jest.fn().mockImplementation(async () => {
      interaction.deferred = true;
    }),
    showModal: jest.fn(),
    reply: jest.fn().mockResolvedValue(undefined),
    editReply: jest.fn().mockResolvedValue(undefined),
  } as any;
  const confirm = async (reason = '') => {
    if (!interaction.deferred) {
      expect(interaction.showModal).toHaveBeenCalledTimes(1);
      return fixture.interactionHandler.handleModalSubmit({
        id: 'submit-1',
        customId: interaction.showModal.mock.calls[0][0].toJSON().custom_id,
        user: interaction.user,
        guildId: guild.id,
        memberPermissions: interaction.memberPermissions,
        fields: { getTextInputValue: () => reason },
        deferReply: jest.fn(),
        reply: jest.fn(),
        editReply: interaction.editReply,
      } as never);
    }
    return handleSlashCommandConfirmationButton({
      id: 'confirm-1',
      customId:
        interaction.editReply.mock.calls[0][0].components[0].components[0].toJSON().custom_id,
      user: interaction.user,
      guildId: guild.id,
      update: jest.fn(),
      reply: jest.fn(),
      editReply: interaction.editReply,
    } as any);
  };
  return { ...fixture, getServerConfig, interaction, confirm, guild };
}

test('a picked account opens a private final form with an editable slash reason', async () => {
  const f = arrange();
  f.interaction.options.getString = (name: string) => (name === 'reason' ? 'Initial notes' : null);
  await f.handler.handleSlashCommand(f.interaction);
  expect(f.interaction.showModal).toHaveBeenCalledTimes(1);
  expect(f.interaction.reply).not.toHaveBeenCalled();
  const form = f.interaction.showModal.mock.calls[0][0].toJSON();
  expect(form.components[1].component.value).toBe('Initial notes');
  expect(form.components[0].content).toContain('target#0001');
  expect(form.components[0].content).toContain('Fictional Server');
  expect(form.components[0].content).toMatch(/already left.*ban this account by ID.*rejoining/i);
  expect(f.userModerationService.banUserById).not.toHaveBeenCalled();
  await f.confirm(' Edited audit notes ');
  expect(f.userModerationService.banUserById).toHaveBeenCalledWith(
    f.guild,
    'user-1',
    'Edited audit notes',
    f.interaction.user
  );
  expect(JSON.stringify(f.interaction.editReply.mock.calls)).not.toContain('audit notes');
});

test('a required reason can be entered on the final form without a slash argument', async () => {
  const f = arrange();
  f.getServerConfig.mockResolvedValue({ settings: { moderator_ban_action_requires_reason: true } });
  await f.handler.handleSlashCommand(f.interaction);
  expect(f.interaction.showModal).toHaveBeenCalledTimes(1);
  const form = f.interaction.showModal.mock.calls[0][0].toJSON();
  expect(form.components[1].component.required).toBe(true);
  expect(form.components[1].label).toBe('Reason (required)');
  await f.confirm('Required notes');
  expect(f.userModerationService.banUserById).toHaveBeenCalledWith(
    f.guild,
    'user-1',
    'Required notes',
    f.interaction.user
  );
});

test('rejects an overlong slash reason before showing or truncating it', async () => {
  const f = arrange();
  f.interaction.options.getString = (name: string) => (name === 'reason' ? 'a'.repeat(501) : null);
  await f.handler.handleSlashCommand(f.interaction);
  expect(f.interaction.showModal).not.toHaveBeenCalled();
  expect(f.interaction.reply.mock.calls[0][0].content).toContain('500');
  expect(f.interaction.reply.mock.calls[0][0].components).toBeUndefined();
});
test.each([
  { moderator_ban_action_enabled: false },
  { moderator_ban_action_requires_reason: true },
])('slash confirmation rechecks changed policy %j', async (settings) => {
  const f = arrange();
  await f.handler.handleSlashCommand(f.interaction);
  f.getServerConfig.mockResolvedValue({ settings });
  await f.confirm();
  expect(f.userModerationService.banUserById).not.toHaveBeenCalled();
  expect(f.userModerationService.banUser).not.toHaveBeenCalled();
});
test('ban_by_id_preserves_departed_subject', async () => {
  const f = arrange();
  await f.handler.handleSlashCommand(f.interaction);
  await f.confirm();
  const departedBanTargetId = f.userModerationService.banUserById.mock.calls[0][1];
  expect(departedBanTargetId).toBe('user-1');
});
test('expired slash confirmation cannot enforce', async () => {
  jest.useFakeTimers();
  try {
    const f = arrange();
    await f.handler.handleSlashCommand(f.interaction);
    jest.advanceTimersByTime(10 * 60 * 1000 + 1);
    await f.confirm();
    const enforcementCountAfterExpiredConfirmation =
      f.userModerationService.banUserById.mock.calls.length;
    expect(enforcementCountAfterExpiredConfirmation).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test('slash execution rechecks fresh bot capabilities', async () => {
  const f = arrange();
  await f.handler.handleSlashCommand(f.interaction);
  f.guild.members.fetchMe.mockResolvedValue({ permissions: { has: () => false } });
  await f.confirm();
  expect(f.userModerationService.banUserById).not.toHaveBeenCalled();
});

test('accepts an exact raw Discord ID for a never-member', async () => {
  const f = arrange();
  const id = '123456789012345678';
  f.interaction.options.getUser = () => null;
  f.interaction.options.getString = (name: string) => (name === 'user-id' ? id : null);
  f.guild.client.users = { fetch: jest.fn().mockResolvedValue({ id, tag: 'outside-user' }) };
  await f.handler.handleSlashCommand(f.interaction);
  expect(f.interaction.editReply.mock.calls[0][0].content).toContain(id);
  expect(f.interaction.editReply.mock.calls[0][0].content).toContain('Fictional Server');
  expect(f.interaction.editReply.mock.calls[0][0].content).toMatch(
    /close all their open cases on this server/i
  );
  expect(f.interaction.showModal).not.toHaveBeenCalled();
  await f.confirm();
  expect(f.userModerationService.banUserById).toHaveBeenCalledWith(
    f.guild,
    id,
    'No reason provided',
    f.interaction.user
  );
});

test.each(['0', '1e18', '123.5', '<@123456789012345678>', '18446744073709551616'])(
  'rejects invalid raw ID %s',
  async (id) => {
    const f = arrange();
    f.interaction.options.getUser = () => null;
    f.interaction.options.getString = (name: string) => (name === 'user-id' ? id : null);
    await f.handler.handleSlashCommand(f.interaction);
    expect(f.interaction.reply.mock.calls[0][0].content).toContain('valid Discord user ID');
    expect(f.interaction.reply.mock.calls[0][0].components).toBeUndefined();
  }
);

test('rejects simultaneous picker and raw-ID targets', async () => {
  const f = arrange();
  f.interaction.options.getString = (name: string) =>
    name === 'user-id' ? '123456789012345678' : null;
  await f.handler.handleSlashCommand(f.interaction);
  expect(f.interaction.reply.mock.calls[0][0].content).toContain('exactly one');
  expect(f.interaction.reply.mock.calls[0][0].components).toBeUndefined();
});

test.each([10013, 50013])('raw-ID lookup failure %s never offers enforcement', async (code) => {
  const f = arrange();
  f.interaction.options.getUser = () => null;
  f.interaction.options.getString = (name: string) =>
    name === 'user-id' ? '123456789012345678' : null;
  f.guild.client.users = { fetch: jest.fn().mockRejectedValue({ code }) };
  await f.handler.handleSlashCommand(f.interaction);
  expect(f.interaction.editReply).toHaveBeenCalledWith({
    content:
      code === 10013
        ? 'No Discord user exists with that ID.'
        : 'Could not look up that Discord user. No ban was attempted.',
  });
  expect(f.userModerationService.banUserById).not.toHaveBeenCalled();
});

test('does not report success for a false ban result', async () => {
  const f = arrange();
  f.userModerationService.banUserById.mockResolvedValue(false);
  await f.handler.handleSlashCommand(f.interaction);
  await f.confirm();
  expect(f.interaction.editReply).toHaveBeenCalledWith(
    expect.objectContaining({
      content: expect.stringContaining('could not be confirmed'),
    })
  );
});

test('confirmation cannot execute a ban twice', async () => {
  const f = arrange();
  await f.handler.handleSlashCommand(f.interaction);
  await f.confirm();
  await f.confirm();
  expect(f.userModerationService.banUserById).toHaveBeenCalledTimes(1);
});
