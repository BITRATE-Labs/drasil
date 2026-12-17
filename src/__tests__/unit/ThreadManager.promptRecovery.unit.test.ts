import { Collection } from 'discord.js';
import {
  DEFAULT_VERIFICATION_PROMPT_TEMPLATE,
  renderVerificationPromptTemplate,
} from '../../utils/verificationPromptTemplate';
import { buildMember, setupThreadRecovery } from './threadManagerTestHarness';

describe('ThreadManager (unit)', () => {
  const { getContext, prompt, manager, createCase } = setupThreadRecovery();

  function mockPromptMessage(message: { id: string }) {
    const { thread } = getContext();
    (thread.messages.fetch as jest.Mock).mockResolvedValueOnce(new Map([[message.id, message]]));
  }

  async function expectPromptReused(event: Awaited<ReturnType<typeof createCase>>) {
    const { thread } = getContext();
    expect(
      (await manager().repairVerificationThread(buildMember('guild-1', 'user-1'), event))
        .promptAlreadyPresent
    ).toBe(true);
    expect(thread.send).not.toHaveBeenCalled();
  }

  describe('initial verification setup recovery', () => {
    it('fetches the stored prompt after restart without scanning history or sending', async () => {
      const { thread } = getContext();

      const event = await createCase({ initial_verification_prompt_message_id: 'saved-prompt' });
      (thread.messages.fetch as jest.Mock).mockResolvedValueOnce(prompt());
      const result = await manager().repairVerificationThread(
        buildMember('guild-1', 'user-1'),
        event
      );
      expect(result.promptAlreadyPresent).toBe(true);
      expect(thread.messages.fetch).toHaveBeenCalledWith({ message: 'saved-prompt', force: true });
      expect(thread.messages.fetch).toHaveBeenCalledTimes(1);
      expect(thread.send).not.toHaveBeenCalled();
    });

    it('replaces a confirmed missing stored prompt after readable history confirms absence', async () => {
      const { thread, verificationEventRepository } = getContext();

      const event = await createCase({
        initial_verification_prompt_message_id: 'deleted-prompt',
        unrelated: true,
      });
      (thread.messages.fetch as jest.Mock)
        .mockRejectedValueOnce({ code: 10008 })
        .mockResolvedValueOnce(new Map());
      const result = await manager().repairVerificationThread(
        buildMember('guild-1', 'user-1'),
        event
      );
      expect(result.promptSent).toBe(true);
      expect(thread.send).toHaveBeenCalledTimes(1);
      expect((await verificationEventRepository.findById(event.id))?.metadata).toMatchObject({
        unrelated: true,
        initial_verification_prompt_message_id: 'message-1',
      });
    });

    it.each([50001, 50013, 'ETIMEDOUT'])(
      'does not replace an unreadable stored prompt (%s)',
      async (code) => {
        const { thread } = getContext();

        const event = await createCase({ initial_verification_prompt_message_id: 'saved-prompt' });
        (thread.messages.fetch as jest.Mock).mockRejectedValueOnce(
          Object.assign(new Error('unreadable'), { code })
        );
        await expect(
          manager().repairVerificationThread(buildMember('guild-1', 'user-1'), event)
        ).rejects.toThrow('unreadable');
        expect(thread.send).not.toHaveBeenCalled();
        expect(thread.messages.fetch).toHaveBeenCalledTimes(1);
      }
    );

    it('does not send when history cannot be read', async () => {
      const { thread } = getContext();

      const event = await createCase();
      (thread.messages.fetch as jest.Mock).mockRejectedValueOnce(new Error('history unavailable'));
      await expect(
        manager().repairVerificationThread(buildMember('guild-1', 'user-1'), event)
      ).rejects.toThrow('history unavailable');
      expect(thread.send).not.toHaveBeenCalled();
    });

    it.each([
      ['unrelated mention', 'admin_actions:m:c:user-1:_:other-case', 'Note about <@user-1>'],
      ['unbound unrelated mention', 'admin_actions:m:c:user-1', 'Note about <@user-1>'],
      ['foreign bot', 'admin_actions:m:c:user-1:_:ver-1', 'Welcome <@user-1>'],
    ])('does not mistake %s for the initial prompt', async (variant, customId, content) => {
      const { thread } = getContext();

      const event = await createCase();
      const message = prompt(customId, content);
      if (variant === 'foreign bot') message.author.id = 'other-bot';
      mockPromptMessage(message);
      expect(
        (await manager().repairVerificationThread(buildMember('guild-1', 'user-1'), event))
          .promptSent
      ).toBe(true);
      expect(thread.send).toHaveBeenCalledTimes(1);
    });

    it.each(['admin_actions:m:c:user-1', 'admin_actions:menu:case:user-1'])(
      'recovers the shipped unbound prompt %s with its complete button shape',
      async (customId) => {
        const { thread, verificationEventRepository } = getContext();

        const event = await createCase();
        const message = {
          ...prompt(
            customId,
            renderVerificationPromptTemplate(DEFAULT_VERIFICATION_PROMPT_TEMPLATE, {
              userMention: '<@user-1>',
              serverName: 'Test Guild',
            })
          ),
          channelId: thread.id,
          guildId: 'guild-1',
          type: 0,
          embeds: [],
          attachments: new Collection(),
          components: [
            { type: 1, components: [{ type: 2, customId, label: 'Admin Actions', style: 1 }] },
          ],
        };
        mockPromptMessage(message);
        await expectPromptReused(event);
        expect((await verificationEventRepository.findById(event.id))?.metadata).toMatchObject({
          initial_verification_prompt_message_id: 'saved-prompt',
        });
      }
    );

    it.each(['changed', 'unavailable'])(
      'recovers the complete shipped legacy prompt with %s config',
      async (mode) => {
        const { thread, configService, verificationEventRepository } = getContext();

        const event = await createCase();
        const message = {
          ...prompt('admin_actions:m:c:user-1', 'Historical custom wording for <@user-1>'),
          channelId: thread.id,
          guildId: 'guild-1',
          type: 0,
          embeds: [],
          attachments: new Collection(),
          components: [
            {
              type: 1,
              components: [
                { type: 2, customId: 'admin_actions:m:c:user-1', label: 'Admin Actions', style: 1 },
              ],
            },
          ],
        };
        if (mode === 'unavailable')
          (configService.getServerConfig as jest.Mock).mockRejectedValue(
            new Error('config unavailable')
          );
        else
          (configService.getServerConfig as jest.Mock).mockResolvedValue({
            settings: { verification_prompt_template: 'New prompt for {userMention}' },
          });
        mockPromptMessage(message);
        await expectPromptReused(event);
        expect((await verificationEventRepository.findById(event.id))?.metadata).toMatchObject({
          initial_verification_prompt_message_id: message.id,
        });
      }
    );
    it.each([
      'secondary',
      'multiple-buttons',
      'evidence',
      'wrong-bot',
      'wrong-member',
      'wrong-thread',
      'review-thread',
    ])('rejects an unsupported historical prompt shape: %s', async (variant) => {
      const { thread, verificationEventRepository } = getContext();

      const event = await createCase(
        variant === 'review-thread' ? { thread_type: 'report_review' } : {}
      );
      const button = {
        type: 2,
        customId:
          variant === 'wrong-member'
            ? 'admin_actions:m:c:someone-else'
            : 'admin_actions:m:c:user-1',
        label: variant === 'secondary' ? 'Other Actions' : 'Admin Actions',
        style: variant === 'secondary' ? 2 : 1,
      };
      const message = {
        id: 'historical',
        author: { id: variant === 'wrong-bot' ? 'other-bot' : 'bot-1' },
        channelId: variant === 'wrong-thread' ? 'other-thread' : thread.id,
        guildId: 'guild-1',
        type: 0,
        content: 'Historical custom prompt',
        embeds: variant === 'evidence' ? [{}] : [],
        attachments: new Collection(),
        components: [
          { type: 1, components: variant === 'multiple-buttons' ? [button, button] : [button] },
        ],
      };
      mockPromptMessage(message);
      const result = await manager().repairVerificationThread(
        buildMember('guild-1', 'user-1'),
        event
      );
      expect(result.promptAlreadyPresent).toBe(false);
      expect(thread.send).toHaveBeenCalledTimes(variant === 'review-thread' ? 0 : 1);
      expect((await verificationEventRepository.findById(event.id))?.metadata).not.toMatchObject({
        initial_verification_prompt_message_id: 'historical',
      });
    });
    it('finds a prompt older than the first history page before considering replacement', async () => {
      const { thread } = getContext();

      const event = await createCase();
      const recent = new Collection(
        Array.from({ length: 100 }, (_, index) => {
          const message = { ...prompt('unrelated', 'Case note'), id: `recent-${index}` };
          return [message.id, message] as const;
        })
      );
      (thread.messages.fetch as jest.Mock)
        .mockResolvedValueOnce(recent)
        .mockResolvedValueOnce(new Collection([['saved-prompt', prompt()]]));
      const result = await manager().repairVerificationThread(
        buildMember('guild-1', 'user-1'),
        event
      );
      expect(result.promptAlreadyPresent).toBe(true);
      expect(thread.messages.fetch).toHaveBeenLastCalledWith({ limit: 100, before: 'recent-99' });
      expect(thread.send).not.toHaveBeenCalled();
    });
  });
});
