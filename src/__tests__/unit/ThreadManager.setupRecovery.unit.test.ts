import { SecurityActionService } from '../../services/SecurityActionService';
import { Client } from 'discord.js';
import { DetectionType, VerificationStatus } from '../../repositories/types';
import { buildMember, buildThread, setupThreadRecovery } from './threadManagerTestHarness';

describe('ThreadManager (unit)', () => {
  const { getContext, createPendingEvent, deferred, prompt, manager, createCase } =
    setupThreadRecovery();

  describe('initial verification setup recovery', () => {
    it('coordinates repair while creation pauses after storing the thread ID', async () => {
      const { verificationEventRepository, channel, thread } = getContext();

      const stored = deferred<void>();
      const resume = deferred<void>();
      const setThreadIdentity = verificationEventRepository.setThreadIdentity.bind(
        verificationEventRepository
      );
      jest
        .spyOn(verificationEventRepository, 'setThreadIdentity')
        .mockImplementation(async (id, threadId, threadType, patch) => {
          const result = await setThreadIdentity(id, threadId, threadType, patch);
          stored.resolve();
          await resume.promise;
          return result;
        });
      const event = await createPendingEvent();
      const service = manager();
      const creating = service.createVerificationThread(buildMember('guild-1', 'user-1'), event);
      await stored.promise;
      const persisted = (await verificationEventRepository.findById(event.id))!;
      const repairing = service.repairVerificationThread(
        buildMember('guild-1', 'user-1'),
        persisted
      );
      resume.resolve();
      const [created, repaired] = await Promise.all([creating, repairing]);
      expect(created?.id).toBe('thread-1');
      expect(repaired.threadId).toBe('thread-1');
      expect(channel.threads.create).toHaveBeenCalledTimes(1);
      expect(thread.send).toHaveBeenCalledTimes(1);
    });

    it('coordinates two repairs inspecting a missing prompt', async () => {
      const { thread, channel } = getContext();

      const entered = deferred<void>();
      const resume = deferred<Map<string, never>>();
      (thread.messages.fetch as jest.Mock).mockImplementation(async () => {
        entered.resolve();
        return resume.promise;
      });
      const event = await createCase();
      const service = manager();
      const first = service.repairVerificationThread(buildMember('guild-1', 'user-1'), event);
      await entered.promise;
      const second = service.repairVerificationThread(buildMember('guild-1', 'user-1'), {
        ...event,
      });
      resume.resolve(new Map<string, never>());
      const results = await Promise.all([first, second]);
      expect(results.map((result) => result.threadId)).toEqual(['thread-1', 'thread-1']);
      expect(channel.threads.create).not.toHaveBeenCalled();
      expect(thread.send).toHaveBeenCalledTimes(1);
    });

    it('preserves a newer thread identity while retiring its late created thread', async () => {
      const { channel, verificationEventRepository, thread } = getContext();

      const event = await createPendingEvent();
      channel.threads.create.mockImplementationOnce(async () => {
        await verificationEventRepository.setThreadIdentity(
          event.id,
          'newer-thread',
          'verification',
          { retained: true }
        );
        return thread;
      });
      expect(
        await manager().createVerificationThread(buildMember('guild-1', 'user-1'), event)
      ).toBeNull();
      expect((await verificationEventRepository.findById(event.id))?.thread_id).toBe(
        'newer-thread'
      );
      expect(thread.members.add).not.toHaveBeenCalled();
      expect(thread.send).not.toHaveBeenCalled();
      expect(thread.setArchived).toHaveBeenCalledWith(true);
    });
    it('surfaces failed retirement of an exact late prompt', async () => {
      const { thread, verificationEventRepository } = getContext();

      const event = await createCase();
      const deletion = jest.fn().mockRejectedValue(new Error('delete unavailable'));
      thread.send.mockImplementationOnce(async () => {
        await verificationEventRepository.update(event.id, { status: VerificationStatus.VERIFIED });
        return { id: 'late-prompt', delete: deletion } as never;
      });
      await expect(
        manager().repairVerificationThread(buildMember('guild-1', 'user-1'), event)
      ).rejects.toThrow('delete unavailable');
      expect(thread.setArchived).toHaveBeenCalledWith(true);
      expect(thread.setLocked).toHaveBeenCalledWith(true);
      expect((await verificationEventRepository.findById(event.id))?.status).toBe('verified');
    });

    it.each(['routing', 'repair-unarchive', 'repair-add', 'repair-add-absent', 'send'])(
      'retires setup when resolution wins during %s',
      async (stage) => {
        const { verificationEventRepository, thread } = getContext();

        const event = stage === 'routing' ? await createPendingEvent() : await createCase();
        const resolve = () =>
          verificationEventRepository.update(event.id, {
            status: VerificationStatus.VERIFIED,
            metadata: { retained: 'terminal' },
          });
        const service = manager();
        const deletion = jest.fn().mockResolvedValue(undefined);
        if (stage === 'routing')
          jest
            .spyOn(
              service as unknown as { addCaseResponderMembers: () => Promise<unknown> },
              'addCaseResponderMembers'
            )
            .mockImplementation(async () => {
              await resolve();
              return { addedUserIds: [], warnings: [] };
            });
        if (stage === 'repair-unarchive') {
          Object.assign(thread, { archived: true });
          thread.setArchived.mockImplementationOnce(async () => {
            await resolve();
            return thread;
          });
        }
        if (stage === 'repair-add-absent')
          (thread.members.fetch as jest.Mock).mockResolvedValueOnce(null);
        if (stage === 'repair-add' || stage === 'repair-add-absent')
          (thread.members.add as jest.Mock).mockImplementationOnce(resolve);
        if (stage === 'send')
          thread.send.mockImplementationOnce(async () => {
            await resolve();
            return { id: 'late-prompt', delete: deletion } as never;
          });
        if (stage === 'routing')
          await service.createVerificationThread(buildMember('guild-1', 'user-1'), event);
        else await service.repairVerificationThread(buildMember('guild-1', 'user-1'), event);
        if (stage === 'repair-add-absent')
          expect(thread.members.remove).toHaveBeenCalledWith('user-1');
        if (stage === 'repair-add') expect(thread.members.remove).not.toHaveBeenCalled();
        if (stage === 'send') expect(deletion).toHaveBeenCalledTimes(1);
        else expect(thread.send).not.toHaveBeenCalled();
        expect(thread.setLocked).toHaveBeenCalledWith(true);
        expect(thread.setArchived).toHaveBeenCalledWith(true);
        expect((await verificationEventRepository.findById(event.id))?.metadata).toMatchObject({
          retained: 'terminal',
        });
        expect((await verificationEventRepository.findById(event.id))?.metadata).not.toHaveProperty(
          'initial_verification_prompt_message_id'
        );
      }
    );

    it.each([
      'before-retirement',
      'remove',
      'lock',
      'archive',
      'preexisting',
      'replacement',
      'later-terminal',
    ])('keeps the reopened case usable across obsolete retirement: %s', async (stage) => {
      const { thread, verificationEventRepository, channel } = getContext();

      const event = await createCase({ retained: true });
      const entered = deferred<void>();
      const resume = deferred<void>();
      let present = stage === 'preexisting';
      Object.assign(thread, { archived: false, locked: false });
      (thread.members.fetch as jest.Mock).mockImplementation(async () =>
        present ? { id: 'user-1' } : null
      );
      (thread.members.add as jest.Mock).mockImplementation(async () => {
        present = true;
      });
      (thread.members.remove as jest.Mock).mockImplementation(async () => {
        if (stage === 'remove') {
          entered.resolve();
          await resume.promise;
        }
        present = false;
      });
      thread.setLocked.mockImplementation(async (locked) => {
        if (locked && stage === 'lock') {
          entered.resolve();
          await resume.promise;
        }
        Object.assign(thread, { locked });
        return thread;
      });
      thread.setArchived.mockImplementation(async (archived) => {
        if (archived && !['remove', 'lock'].includes(stage)) {
          entered.resolve();
          await resume.promise;
        }
        Object.assign(thread, { archived });
        return thread;
      });
      // Resolve after membership was added, so setup owns only that addition.
      (thread.messages.fetch as jest.Mock).mockImplementationOnce(async () => {
        await verificationEventRepository.update(event.id, {
          status: VerificationStatus.VERIFIED,
        });
        return new Map();
      });
      if (stage === 'before-retirement') {
        const find = verificationEventRepository.findById.bind(verificationEventRepository);
        let paused = false;
        jest.spyOn(verificationEventRepository, 'findById').mockImplementation(async (id) => {
          const snapshot = await find(id);
          if (!paused && snapshot?.status === VerificationStatus.VERIFIED) {
            paused = true;
            entered.resolve();
            await resume.promise;
          }
          return snapshot;
        });
      }
      const service = manager();
      const repairing = service.repairVerificationThread(buildMember('guild-1', 'user-1'), event);
      await entered.promise;
      const reopened = (await verificationEventRepository.reopen(event.id))!;
      const replacement = buildThread('replacement');
      if (stage === 'replacement') {
        Object.assign(
          reopened,
          await verificationEventRepository.setThreadIdentity(
            event.id,
            replacement.id,
            'verification'
          )
        );
        (channel.threads.fetch as jest.Mock).mockImplementation(async (id) =>
          id === replacement.id ? replacement : thread
        );
      }
      const reopening = service.reopenVerificationThread(reopened);
      // Let reopen reach its awaited Discord effect or the setup owner barrier.
      await new Promise((resolve) => setImmediate(resolve));
      if (stage === 'later-terminal')
        await verificationEventRepository.update(event.id, { status: VerificationStatus.BANNED });
      resume.resolve();
      await Promise.all([repairing, reopening]);
      expect(await verificationEventRepository.findById(event.id)).toMatchObject({
        case_revision: 1,
        status: stage === 'later-terminal' ? 'banned' : 'pending',
        thread_id: stage === 'replacement' ? replacement.id : thread.id,
        metadata: { retained: true },
      });
      if (stage === 'replacement') {
        expect(replacement.setArchived).toHaveBeenCalledWith(false);
        expect(replacement.setLocked).toHaveBeenCalledWith(false);
      } else if (stage === 'later-terminal') {
        expect(thread.archived).toBe(true);
        expect(thread.locked).toBe(true);
      } else {
        expect(thread.archived).toBe(false);
        expect(thread.locked).toBe(false);
        expect(present).toBe(true);
      }
      if (stage === 'preexisting') expect(thread.members.remove).not.toHaveBeenCalled();
      expect(channel.threads.create).not.toHaveBeenCalled();
    });

    it('recovers a sent prompt after its metadata write fails', async () => {
      const { thread, verificationEventRepository } = getContext();

      const event = await createCase();
      thread.send.mockResolvedValueOnce({ id: 'saved-prompt' } as never);
      // Fail only the new prompt identity write, preserving real repository behavior otherwise.
      const patch = verificationEventRepository.patchMetadata.bind(verificationEventRepository);
      jest
        .spyOn(verificationEventRepository, 'patchMetadata')
        .mockImplementationOnce(async (id, data, options) => {
          if ('initial_verification_prompt_message_id' in data)
            throw new Error('write interrupted');
          return patch(id, data, options);
        });
      await expect(
        manager().repairVerificationThread(buildMember('guild-1', 'user-1'), event)
      ).rejects.toThrow('write interrupted');
      (thread.messages.fetch as jest.Mock).mockResolvedValueOnce(
        new Map([['saved-prompt', prompt()]])
      );
      expect(
        (await manager().repairVerificationThread(buildMember('guild-1', 'user-1'), event))
          .promptAlreadyPresent
      ).toBe(true);
      expect(thread.send).toHaveBeenCalledTimes(1);
    });

    it('recovers creation after member addition failed without creating a second thread', async () => {
      const { thread, verificationEventRepository, channel } = getContext();

      const event = await createPendingEvent();
      const service = manager();
      const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const member = buildMember('guild-1', 'user-1');
      (thread.members.add as jest.Mock).mockRejectedValueOnce(new Error('member add failed'));
      // Membership screening discovered on refresh stops retries immediately.
      Object.assign(member, {
        fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1', 'Test Guild', true)),
      });
      jest.useFakeTimers();
      await Promise.all([
        expect(service.createVerificationThread(member, event)).rejects.toThrow(
          'Failed to add flagged user'
        ),
        jest.runAllTimersAsync(),
      ]);
      const persisted = (await verificationEventRepository.findById(event.id))!;
      const result = await service.repairVerificationThread(
        buildMember('guild-1', 'user-1'),
        persisted
      );
      expect(result.promptSent).toBe(true);
      expect(channel.threads.create).toHaveBeenCalledTimes(1);
      expect(thread.send).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Failed to add user-1 to verification thread thread-1; retrying in 750ms:',
        expect.objectContaining({ message: 'member add failed' })
      );
      warn.mockRestore();
      error.mockRestore();
    });

    it('preserves newer resolution and metadata while a stale setup finishes', async () => {
      const { thread, verificationEventRepository } = getContext();

      const event = await createPendingEvent();
      const add = thread.members.add as jest.Mock;
      add.mockImplementationOnce(async () => {
        await verificationEventRepository.update(event.id, {
          status: VerificationStatus.CLOSED_NO_ACTION,
          metadata: { member_left: true, reminder_count: 2 },
        });
      });
      await manager().createVerificationThread(buildMember('guild-1', 'user-1'), event);
      expect(await verificationEventRepository.findById(event.id)).toMatchObject({
        status: VerificationStatus.CLOSED_NO_ACTION,
        metadata: {
          member_left: true,
          reminder_count: 2,
        },
      });
      expect(thread.send).not.toHaveBeenCalled();
      expect(thread.setLocked).toHaveBeenCalledWith(true);
      expect(thread.setArchived).toHaveBeenCalledWith(true);
      expect(thread.members.remove).toHaveBeenCalledWith('user-1');
    });

    it.each([false, true])(
      'keeps thread identity and type consistent if a separate metadata write fails (legacy=%s)',
      async (legacy) => {
        const { verificationEventRepository, thread, channel } = getContext();

        const event = await createPendingEvent();
        if (legacy) {
          const updated = await verificationEventRepository.update(event.id, {
            thread_id: 'legacy-review',
            metadata: { thread_type: 'report_review', retained: true },
          });
          Object.assign(event, updated);
        }
        const patch = verificationEventRepository.patchMetadata.bind(verificationEventRepository);
        jest
          .spyOn(verificationEventRepository, 'patchMetadata')
          .mockImplementation(async (id, data, options) => {
            if ('thread_type' in data) throw new Error('separate thread type write failed');
            return patch(id, data, options);
          });
        const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const service = manager();
        // A failed separate type write must never leave a newly persisted identity
        // paired with its old type or hidden from the caller.
        await service
          .createVerificationThread(buildMember('guild-1', 'user-1'), event)
          .catch(() => null);
        expect(await verificationEventRepository.findById(event.id)).toMatchObject({
          thread_id: 'thread-1',
          metadata: { thread_type: 'verification' },
        });
        expect(event.thread_id).toBe('thread-1');
        expect(event.metadata).toMatchObject({ thread_type: 'verification' });
        (thread.messages.fetch as jest.Mock).mockResolvedValueOnce({
          ...prompt(),
          id: 'message-1',
        });
        expect(
          (await service.createVerificationThread(buildMember('guild-1', 'user-1'), event))?.id
        ).toBe('thread-1');
        expect(channel.threads.create).toHaveBeenCalledTimes(1);
        expect(thread.send).toHaveBeenCalledTimes(1);
        error.mockRestore();
      }
    );

    it('creates a user-visible thread when promoting a legacy report review', async () => {
      const { verificationEventRepository, channel } = getContext();

      const event = await createCase({ thread_type: 'report_review' });
      const reviewThread = buildThread('review-thread');
      await verificationEventRepository.update(event.id, { thread_id: reviewThread.id });
      event.thread_id = reviewThread.id;
      channel.threads.fetch!.mockResolvedValue(reviewThread);
      const created = await manager().createVerificationThread(
        buildMember('guild-1', 'user-1'),
        event
      );
      expect(created?.id).toBe('thread-1');
      expect(channel.threads.create).toHaveBeenCalledTimes(1);
      expect(reviewThread.members.add).not.toHaveBeenCalled();
      expect(reviewThread.send).not.toHaveBeenCalled();
    });

    it.each(['repair-first', 'promotion-first', 'repair-only'])(
      'keeps legacy review private during %s setup',
      async (order) => {
        const { verificationEventRepository, channel, thread } = getContext();

        const event = await createCase({ thread_type: 'report_review' });
        const reviewThread = buildThread('review-thread');
        await verificationEventRepository.update(event.id, { thread_id: reviewThread.id });
        event.thread_id = reviewThread.id;
        channel.threads.fetch!.mockResolvedValue(reviewThread);
        const entered = deferred<void>();
        const resume = deferred<void>();
        const find = verificationEventRepository.findById.bind(verificationEventRepository);
        jest.spyOn(verificationEventRepository, 'findById').mockImplementationOnce(async (id) => {
          entered.resolve();
          await resume.promise;
          return find(id);
        });
        const service = manager();
        const member = buildMember('guild-1', 'user-1');
        const first =
          order === 'promotion-first'
            ? service.createVerificationThread(member, { ...event })
            : service.repairVerificationThread(member, { ...event });
        await entered.promise;
        const second =
          order === 'repair-only'
            ? Promise.resolve(null)
            : order === 'promotion-first'
              ? service.repairVerificationThread(member, { ...event })
              : service.createVerificationThread(member, { ...event });
        resume.resolve();
        await Promise.all([first, second]);
        expect(reviewThread.members.add).not.toHaveBeenCalled();
        expect(reviewThread.send).not.toHaveBeenCalled();
        expect(channel.threads.create).toHaveBeenCalledTimes(order === 'repair-only' ? 0 : 1);
        expect(thread.send).toHaveBeenCalledTimes(order === 'repair-only' ? 0 : 1);
        expect((await find(event.id))?.thread_id).toBe(
          order === 'repair-only' ? 'review-thread' : 'thread-1'
        );
      }
    );

    it('keeps the direct delayed-repair caller from exposing a legacy thread', async () => {
      const {
        verificationEventRepository,
        channel,
        serverMemberRepository,
        userRepository,
        serverRepository,
      } = getContext();

      const event = await createCase({
        thread_type: 'report_review',
        action_failures: [
          { action: 'thread', message: 'Promotion failed', at: new Date().toISOString() },
        ],
      });
      const reviewThread = buildThread('review-thread');
      await verificationEventRepository.update(event.id, { thread_id: reviewThread.id });
      channel.threads.fetch!.mockResolvedValue(reviewThread);
      const service = new SecurityActionService(
        {} as never,
        {} as never,
        serverMemberRepository,
        verificationEventRepository,
        userRepository,
        serverRepository,
        {} as never,
        manager(),
        {} as never,
        {} as Client
      );
      const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await service['runDelayedThreadRepair'](buildMember('guild-1', 'user-1'), event.id, {
          label: 'SUSPICIOUS',
          confidence: 0.9,
          reasons: [],
          triggerSource: DetectionType.USER_REPORT,
          triggerContent: '',
        });
      } finally {
        error.mockRestore();
      }
      expect(reviewThread.members.add).not.toHaveBeenCalled();
      expect(reviewThread.send).not.toHaveBeenCalled();
      expect(channel.threads.create).not.toHaveBeenCalled();
    });

    it('creates a missing thread during repair without waiting on its own setup promise', async () => {
      const { thread } = getContext();

      const event = await createPendingEvent();
      expect(
        (await manager().repairVerificationThread(buildMember('guild-1', 'user-1'), event)).threadId
      ).toBe('thread-1');
      expect(thread.send).toHaveBeenCalledTimes(1);
    });
  });
});
