import type { Message } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import type { IGPTService } from '../../services/GPTService';
import type { INotificationManager } from '../../services/NotificationManager';
import {
  buildAnalysisService,
  buildMessage,
  pendingThreadWithoutDetection,
  threadNotifications,
} from './verificationThreadAnalysisServiceTestHarness';

async function arrange() {
  const { verificationRepo, detectionRepo, verificationEvent } =
    await pendingThreadWithoutDetection({ thread_id: 'thread-1' });
  const service = buildAnalysisService({
    configService: { getServerConfig: jest.fn() } as unknown as IConfigService,
    gptService: { analyzeVerificationThreadResponses: jest.fn() } as unknown as IGPTService,
    notificationManager: threadNotifications() as unknown as INotificationManager,
    verificationRepo,
    detectionRepo,
  });
  const post = (author: { id: string; bot?: boolean }): Promise<boolean> =>
    service.handleThreadMessage(
      buildMessage({ author: { username: 'someone', ...author } }).message as unknown as Message
    );
  const staffActivity = async (): Promise<unknown> =>
    (
      (await verificationRepo.findById(verificationEvent.id))?.metadata as Record<
        string,
        unknown
      > | null
    )?.staff_activity_at;
  return { post, staffActivity };
}

describe('staff activity in case threads', () => {
  afterEach(() => jest.useRealTimers());

  it('stamps a moderator message and throttles repeats within an hour', async () => {
    // Arrange
    jest.useFakeTimers({ now: new Date('2026-12-01T10:00:00.000Z'), doNotFake: ['setImmediate'] });
    const { post, staffActivity } = await arrange();

    // Act
    await post({ id: 'moderator-1' });
    const first = await staffActivity();
    jest.setSystemTime(new Date('2026-12-01T10:59:59.000Z'));
    await post({ id: 'moderator-2' });
    const throttled = await staffActivity();
    jest.setSystemTime(new Date('2026-12-01T11:00:00.000Z'));
    await post({ id: 'moderator-1' });

    // Assert
    expect(first).toBe('2026-12-01T10:00:00.000Z');
    expect(throttled).toBe(first);
    expect(await staffActivity()).toBe('2026-12-01T11:00:00.000Z');
  });

  it('never stamps bot messages, including Drasil reminders', async () => {
    const { post, staffActivity } = await arrange();
    await post({ id: 'drasil-bot', bot: true });
    expect(await staffActivity()).toBeUndefined();
  });
});
