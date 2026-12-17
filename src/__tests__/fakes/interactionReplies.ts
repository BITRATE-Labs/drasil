import { MessageFlags, type Client } from 'discord.js';

function replyActions(interaction: { deferred: boolean; replied: boolean }) {
  return {
    deferReply: jest.fn().mockImplementation(async () => {
      interaction.deferred = true;
    }),
    editReply: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
    followUp: jest.fn().mockResolvedValue(undefined),
    reply: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
    update: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
  };
}

export function buttonWithReplies<T extends object>(input: T) {
  const interaction = { ...input, deferred: false, replied: false };
  return Object.assign(interaction, {
    deferUpdate: jest.fn().mockImplementation(async () => {
      interaction.deferred = true;
    }),
    ...replyActions(interaction),
    showModal: jest.fn().mockResolvedValue(undefined),
  });
}

export function selectWithReplies<T extends object>(input: T) {
  const interaction = { ...input, deferred: false, replied: false };
  return Object.assign(interaction, replyActions(interaction));
}

export function modalReplies() {
  return {
    deferReply: jest.fn().mockResolvedValue(undefined),
    editReply: jest.fn().mockResolvedValue(undefined),
    reply: jest.fn().mockResolvedValue(undefined),
    followUp: jest.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  };
}

export function expectDeferredBeforeGuildFetch(
  interaction: { deferReply: unknown },
  client: Pick<Client, 'guilds'>
) {
  expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
    (client.guilds.fetch as jest.Mock).mock.invocationCallOrder[0]
  );
}
