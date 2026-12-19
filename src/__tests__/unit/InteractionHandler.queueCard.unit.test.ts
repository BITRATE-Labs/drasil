import { ActionRowBuilder, ButtonBuilder, MessageFlags, User } from 'discord.js';
import { parseAdminActionCustomId } from '../../utils/adminActionCustomIds';
import { mock } from 'jest-mock-extended';
import type { IModerationQueueRepository } from '../../repositories/ModerationQueueRepository';
import { ModerationQueueItemType, type ModerationQueueItem } from '../../repositories/types';
import {
  buildInteraction,
  grantInteractionPermissions,
  handlerApplications,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

const QUEUE_MESSAGE_ID = 'queue-card-1';

const caseMirror = (verificationEventId: string, queueMessageId: string): ModerationQueueItem => ({
  id: `queue-${verificationEventId}`,
  server_id: 'guild-1',
  user_id: 'user-1',
  item_type: ModerationQueueItemType.CASE_MIRROR,
  verification_event_id: verificationEventId,
  detection_event_id: null,
  report_intake_id: null,
  source_thread_id: null,
  queue_channel_id: 'queue-channel-1',
  queue_message_id: queueMessageId,
  last_source_message_id: null,
  last_notified_at: null,
  created_at: null,
  updated_at: null,
  metadata: null,
});

describe('InteractionHandler queue mirror card controls (unit)', () => {
  const { createHandler, enableModeratorBanActions } = setupInteractions();

  const clickOnQueueCard = async (customId: string, messageId: string) => {
    enableModeratorBanActions();
    const handler = createHandler();
    const queue = mock<IModerationQueueRepository>();
    queue.findCaseMirrorByMessage.mockImplementation(async (_server, _channel, messageId) =>
      messageId === QUEUE_MESSAGE_ID ? caseMirror('ver-1', QUEUE_MESSAGE_ID) : null
    );
    Object.assign(handlerApplications.get(handler)!, { queueCards: queue });
    const interaction = buildInteraction(customId, 'guild-1', { id: 'admin-1' } as User);
    Object.assign(interaction, { message: { id: messageId }, channelId: 'queue-channel-1' });
    grantInteractionPermissions(interaction);
    await handler.handleButtonInteraction(interaction);
    return interaction;
  };

  it('opens the ban form from a legacy ban button on the case queue card', async () => {
    const interaction = await clickOnQueueCard('ban_user-1', QUEUE_MESSAGE_ID);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it('opens the close confirmation from a legacy close button on the case queue card', async () => {
    const interaction = await clickOnQueueCard('close_user-1', QUEUE_MESSAGE_ID);

    const [response] = (interaction.reply as jest.Mock).mock.calls[0];
    const customIds = response.components
      .flatMap((row: ActionRowBuilder<ButtonBuilder>) => row.components)
      .map((button: ButtonBuilder) => (button.toJSON() as { custom_id: string }).custom_id);
    expect(customIds.length).toBeGreaterThan(0);
    expect(
      customIds.map((id: string) => parseAdminActionCustomId(id)?.verificationEventId)
    ).toEqual(customIds.map(() => 'ver-1'));
  });

  it('still rejects a legacy ban button on a message bound to no stored case', async () => {
    const interaction = await clickOnQueueCard('ban_user-1', 'unrelated-message');

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'An error occurred while processing your request.',
      flags: MessageFlags.Ephemeral,
    });
  });
});
