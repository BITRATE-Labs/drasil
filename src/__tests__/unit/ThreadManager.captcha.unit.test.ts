import { Client } from 'discord.js';
import { buildVerificationEvent } from '../fakes/verificationEvents';
import { extractComponentCustomIds, setupThreads } from './threadManagerTestHarness';

describe('ThreadManager (unit)', () => {
  const { getContext, createManager } = setupThreads();

  function captchaManager() {
    const { thread } = getContext();
    const client = { channels: { fetch: jest.fn().mockResolvedValue(thread) } };
    return createManager(client as unknown as Client);
  }

  it('unarchives a case thread before sending a CAPTCHA status', async () => {
    const { thread } = getContext();

    (thread as unknown as { archived: boolean }).archived = true;
    const manager = captchaManager();

    await expect(
      manager.sendCaptchaStatus(
        buildVerificationEvent({ thread_id: thread.id }),
        'Security check completed.'
      )
    ).resolves.toBe(true);

    expect(thread.setArchived).toHaveBeenCalledWith(false, 'Deliver CAPTCHA case status');
    expect(thread.send).toHaveBeenCalledWith({ content: 'Security check completed.' });
  });

  it('returns false when a CAPTCHA challenge cannot be sent', async () => {
    const { thread } = getContext();

    const challengeUrl = 'https://drasil.example/captcha/plaintext-secret-token';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    thread.send.mockRejectedValueOnce(
      Object.assign(new Error(`Invalid request containing ${challengeUrl}`), {
        code: 50035,
        requestBody: { url: challengeUrl },
      })
    );
    const manager = captchaManager();

    await expect(
      manager.sendCaptchaChallenge(buildVerificationEvent({ thread_id: thread.id }), challengeUrl)
    ).resolves.toBeNull();

    expect(warn).toHaveBeenCalledWith(
      'Failed to deliver CAPTCHA challenge for case ver-1 (Discord code: 50035).'
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(challengeUrl);
  });

  it('delivers a CAPTCHA challenge after confirming the subject belongs to the case thread', async () => {
    const { thread } = getContext();

    const manager = captchaManager();

    await expect(
      manager.sendCaptchaChallenge(
        buildVerificationEvent({ thread_id: thread.id }),
        'https://drasil.example/captcha/token'
      )
    ).resolves.toBe('message-1');

    expect(thread.members.fetch).toHaveBeenCalledWith('user-1');
    expect(thread.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Complete the CAPTCHA.',
      })
    );
  });

  it('delivers a generation-bound native image entry button', async () => {
    const { thread } = getContext();

    const client = { channels: { fetch: jest.fn().mockResolvedValue(thread) } };
    const manager = createManager(client as unknown as Client);
    await expect(
      manager.sendCaptchaChallenge(buildVerificationEvent({ thread_id: thread.id }), {
        challengeId: '00000000-0000-4000-8000-000000000001',
        generation: 3,
      })
    ).resolves.toBe('message-1');
    const payload = thread.send.mock.calls[0][0];
    if (typeof payload !== 'object' || !('components' in payload))
      throw new Error('Missing entry components');
    expect(extractComponentCustomIds([...(payload.components ?? [])])).toEqual([
      'captcha:image:open:00000000-0000-4000-8000-000000000001:3',
    ]);
    expect(payload.content).toContain('Complete the CAPTCHA.');
  });

  it('does not deliver a CAPTCHA challenge when the subject cannot access the case thread', async () => {
    const { thread } = getContext();

    (thread.members.fetch as jest.Mock).mockRejectedValueOnce(new Error('Unknown thread member'));
    const manager = captchaManager();

    await expect(
      manager.sendCaptchaChallenge(
        buildVerificationEvent({ thread_id: thread.id }),
        'https://drasil.example/captcha/token'
      )
    ).resolves.toBeNull();

    expect(thread.members.fetch).toHaveBeenCalledWith('user-1');
    expect(thread.send).not.toHaveBeenCalled();
  });

  it('retracts a stale CAPTCHA challenge message', async () => {
    const { thread } = getContext();

    const deleteMessage = jest.fn().mockResolvedValue(undefined);
    (thread.messages.fetch as jest.Mock).mockResolvedValueOnce({ delete: deleteMessage });
    const manager = captchaManager();

    await expect(
      manager.retractCaptchaChallenge(buildVerificationEvent({ thread_id: thread.id }), 'message-1')
    ).resolves.toBe(true);

    expect(thread.messages.fetch).toHaveBeenCalledWith('message-1');
    expect(deleteMessage).toHaveBeenCalledTimes(1);
  });

  it('returns false when a CAPTCHA status thread cannot be unarchived', async () => {
    const { thread } = getContext();

    (thread as unknown as { archived: boolean }).archived = true;
    thread.setArchived.mockRejectedValueOnce(new Error('Discord unavailable'));
    const manager = captchaManager();

    await expect(
      manager.sendCaptchaStatus(
        buildVerificationEvent({ thread_id: thread.id }),
        'Security check completed.'
      )
    ).resolves.toBe(false);
  });
});
