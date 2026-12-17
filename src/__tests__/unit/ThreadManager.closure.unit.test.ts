import { VerificationStatus } from '../../repositories/types';
import { buildVerificationEvent } from '../fakes/verificationEvents';
import { buildThread, setupThreads } from './threadManagerTestHarness';

describe('ThreadManager (unit)', () => {
  const { getContext, createManager, createPendingEvent } = setupThreads();

  function linkEvidenceThread() {
    const { channel, thread } = getContext();
    const evidenceThread = buildThread('evidence-thread-1');
    (channel.threads.fetch as jest.Mock).mockImplementation((threadId: string) =>
      Promise.resolve(threadId === 'evidence-thread-1' ? evidenceThread : thread)
    );
    return evidenceThread;
  }

  it('limits a committed trap receipt to this case and requires the main thread to close', async () => {
    const { channel, thread } = getContext();

    const evidence = buildThread('evidence-thread-1');
    (channel.threads.fetch as jest.Mock).mockImplementation(async (id: string) =>
      id === 'evidence-thread-1' ? evidence : thread
    );
    const event = buildVerificationEvent({
      thread_id: 'thread-1',
      private_evidence_thread_id: 'evidence-thread-1',
      status: VerificationStatus.VERIFIED,
      resolved_by: 'drasil:captcha',
      metadata: { captcha_resolution: { decision: 'restore', protocol_revision: 1 } },
    });
    thread.setLocked.mockRejectedValueOnce(new Error('Thread unavailable'));
    const manager = createManager();
    await expect(
      manager.resolveVerificationThread(event, VerificationStatus.VERIFIED, 'Drasil security check')
    ).resolves.toBe(false);
    expect(evidence.setArchived).toHaveBeenCalledWith(true);
    const message = thread.send.mock.calls[0][0] as { content: string };
    expect(message.content).toContain('Other cases and restrictions are unchanged.');
    expect(message.content).not.toContain('No further moderator action is pending.');
  });

  it('resolves verification thread and locks it', async () => {
    const { thread } = getContext();

    const evidenceThread = linkEvidenceThread();
    const manager = createManager();

    const event = buildVerificationEvent({
      thread_id: 'thread-1',
      private_evidence_thread_id: 'evidence-thread-1',
      status: VerificationStatus.BANNED,
      resolved_at: new Date('2026-01-05T00:00:00Z'),
      notes: 'Confirmed scam',
      metadata: {
        user_snapshot: {
          tag: 'test-user#0001',
          username: 'test-user',
          display_name: 'Test User',
          avatar_url: 'https://example.com/avatar.png',
          account_created_at: '2026-01-01T00:00:00.000Z',
          joined_at: '2026-01-02T00:00:00.000Z',
        },
      },
    });

    const result = await manager.resolveVerificationThread(
      event,
      VerificationStatus.BANNED,
      'admin-1'
    );

    expect(result).toBe(true);
    expect(thread.send).toHaveBeenCalledWith({
      content: expect.stringContaining('Case handled: banned.'),
      allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
    });
    expect(thread.send).toHaveBeenCalledWith({
      content: expect.stringContaining('Action taken by: admin-1'),
      allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
    });
    expect(thread.send).toHaveBeenCalledWith({
      content: expect.stringContaining('- Avatar at time of case: https://example.com/avatar.png'),
      allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
    });
    expect(thread.send).toHaveBeenCalledWith({
      content: expect.stringContaining('- Notes: Confirmed scam'),
      allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
    });
    expect(thread.setArchived).toHaveBeenCalledWith(true);
    expect(thread.setLocked).toHaveBeenCalledWith(true);
    expect(evidenceThread.setArchived).toHaveBeenCalledWith(true);
    expect(evidenceThread.setLocked).toHaveBeenCalledWith(true);
    expect(thread.setLocked.mock.invocationCallOrder[0]).toBeLessThan(
      thread.setArchived.mock.invocationCallOrder[0]
    );
    expect(evidenceThread.setLocked.mock.invocationCallOrder[0]).toBeLessThan(
      evidenceThread.setArchived.mock.invocationCallOrder[0]
    );
  });

  it('closes verification threads even when the final resolution message fails', async () => {
    const { thread, channel } = getContext();

    const evidenceThread = buildThread('evidence-thread-1');
    thread.send.mockRejectedValueOnce(new Error('thread archived'));
    (channel.threads.fetch as jest.Mock).mockImplementation((threadId: string) =>
      Promise.resolve(threadId === 'evidence-thread-1' ? evidenceThread : thread)
    );
    const manager = createManager();

    const result = await manager.resolveVerificationThread(
      buildVerificationEvent({
        thread_id: 'thread-1',
        private_evidence_thread_id: 'evidence-thread-1',
        status: VerificationStatus.CLOSED_NO_ACTION,
      }),
      VerificationStatus.CLOSED_NO_ACTION,
      'admin-1'
    );

    expect(result).toBe(true);
    expect(thread.setLocked).toHaveBeenCalledWith(true);
    expect(thread.setArchived).toHaveBeenCalledWith(true);
    expect(evidenceThread.setLocked).toHaveBeenCalledWith(true);
    expect(evidenceThread.setArchived).toHaveBeenCalledWith(true);
  });

  it('dry-runs and executes resolved thread closure without posting duplicate messages', async () => {
    const { thread } = getContext();

    const evidenceThread = linkEvidenceThread();
    const manager = createManager();
    const event = buildVerificationEvent({
      thread_id: 'thread-1',
      private_evidence_thread_id: 'evidence-thread-1',
      status: VerificationStatus.VERIFIED,
    });

    const dryRun = await manager.closeResolvedVerificationThreads(event);

    expect(dryRun.closedAny).toBe(false);
    expect(dryRun.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadId: 'thread-1', wouldClose: true, closed: false }),
        expect.objectContaining({ threadId: 'evidence-thread-1', wouldClose: true, closed: false }),
      ])
    );
    expect(thread.send).not.toHaveBeenCalled();
    expect(thread.setArchived).not.toHaveBeenCalled();

    const executed = await manager.closeResolvedVerificationThreads(event, { execute: true });

    expect(executed.closedAny).toBe(true);
    expect(thread.send).not.toHaveBeenCalled();
    expect(thread.setLocked).toHaveBeenCalledWith(true);
    expect(evidenceThread.setLocked).toHaveBeenCalledWith(true);
  });

  it('reopens verification thread when available', async () => {
    const { thread, verificationEventRepository } = getContext();

    const evidenceThread = linkEvidenceThread();
    const manager = createManager();

    const created = await createPendingEvent();
    const event = (await verificationEventRepository.update(created.id, {
      thread_id: 'thread-1',
      private_evidence_thread_id: 'evidence-thread-1',
    }))!;

    const result = await manager.reopenVerificationThread(event);

    expect(result).toBe(true);
    expect(thread.setArchived).toHaveBeenCalledWith(false);
    expect(thread.setLocked).toHaveBeenCalledWith(false);
    expect(evidenceThread.setArchived).toHaveBeenCalledWith(false);
    expect(evidenceThread.setLocked).toHaveBeenCalledWith(false);
    expect(thread.setArchived.mock.invocationCallOrder[0]).toBeLessThan(
      thread.setLocked.mock.invocationCallOrder[0]
    );
    expect(evidenceThread.setArchived.mock.invocationCallOrder[0]).toBeLessThan(
      evidenceThread.setLocked.mock.invocationCallOrder[0]
    );
  });
});
