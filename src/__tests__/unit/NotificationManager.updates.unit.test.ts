import { buildVerificationEvent } from '../fakes/verificationEvents';
import { ChannelType, Collection, EmbedBuilder, Message, User } from 'discord.js';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import { GPT_PROFILE_MODEL, GPT_PROFILE_PROMPT_VERSION } from '../../services/GPTService';
import {
  AdminActionType,
  CaptchaChallengeStatus,
  VerificationStatus,
} from '../../repositories/types';
import {
  MockMessage,
  buildClientWithBotBanPermission,
  extractLabels,
  buildCaptchaChallenge,
  buildMember,
  buildSuspiciousDetection,
  setupNotifications,
} from './notificationManagerTestHarness';

function existingNotification(
  adminChannel: ReturnType<ReturnType<typeof setupNotifications>['getContext']>['adminChannel'],
  embed: EmbedBuilder
) {
  const message: MockMessage = { embeds: [embed], edit: jest.fn().mockResolvedValue(undefined) };
  adminChannel.messages.fetch.mockResolvedValue(message as unknown as Message<true>);
  return message;
}

function editedThreadAnalysis(message: MockMessage) {
  const editArgs = message.edit.mock.calls[0][0] as { embeds: EmbedBuilder[] };
  const fields = editArgs.embeds[0].data.fields ?? [];
  return fields.find((field) => field.name === 'Thread Analysis');
}

describe('NotificationManager (unit)', () => {
  const { getContext, createManager } = setupNotifications();

  async function sentRiskAnalysis(
    member: ReturnType<typeof buildMember>,
    detectionResult: DetectionResult,
    messageId: string
  ) {
    const { adminChannel } = getContext();
    const sentMessage: MockMessage = { id: messageId, edit: jest.fn() };
    adminChannel.send.mockResolvedValue(sentMessage);
    const manager = createManager();
    const verificationEvent = buildVerificationEvent({ thread_id: null });
    await manager.upsertSuspiciousUserNotification(member, detectionResult, verificationEvent);
    const sendArgs = adminChannel.send.mock.calls[0][0] as { embeds: EmbedBuilder[] };
    const fields = sendArgs.embeds[0].data.fields ?? [];
    return fields.find((field) => field.name === 'Risk Analysis');
  }

  it('updates notification buttons for pending status with thread action', async () => {
    const { adminChannel } = getContext();

    const message: MockMessage = { edit: jest.fn().mockResolvedValue(undefined) };
    adminChannel.messages.fetch.mockResolvedValue(message as unknown as Message<true>);

    const manager = createManager(buildClientWithBotBanPermission() as any);
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-3',
      thread_id: null,
    });

    await manager.updateNotificationButtons(verificationEvent, VerificationStatus.PENDING);

    expect(message.edit).toHaveBeenCalledTimes(1);
    const editArgs = message.edit.mock.calls[0][0] as { components: unknown[] };
    const labels = extractLabels(editArgs.components);
    expect(labels).toEqual(['Verify', 'Ban...', 'Close', 'Other Actions']);
  });

  it('updates notification buttons from stored notification channel', async () => {
    const { adminChannel } = getContext();

    const message: MockMessage = { edit: jest.fn().mockResolvedValue(undefined) };
    const storedChannel = {
      id: 'observed-channel-1',
      type: ChannelType.GuildText,
      guildId: 'guild-1',
      messages: {
        fetch: jest.fn().mockResolvedValue(message as unknown as Message<true>),
      },
    };
    const client = {
      channels: {
        fetch: jest.fn().mockResolvedValue(storedChannel),
      },
    };
    const manager = createManager(client as any);
    const verificationEvent = buildVerificationEvent({
      notification_channel_id: 'observed-channel-1',
      notification_message_id: 'message-stored-channel',
    });

    await manager.updateNotificationButtons(verificationEvent, VerificationStatus.PENDING);

    expect(client.channels.fetch).toHaveBeenCalledWith('observed-channel-1');
    expect(storedChannel.messages.fetch).toHaveBeenCalledWith('message-stored-channel');
    expect(adminChannel.messages.fetch).not.toHaveBeenCalled();
    expect(message.edit).toHaveBeenCalledTimes(1);
  });

  it('removes repaired action warnings without dropping action log fields', async () => {
    const { adminChannel } = getContext();

    const embed = new EmbedBuilder().setTitle('Suspicious User').addFields(
      {
        name: 'Moderation Action Warning',
        value: 'Warning: Create case thread failed: Missing Access',
        inline: false,
      },
      {
        name: 'Latest Admin Action',
        value: 'Reopened verification by <@admin-1> at <t:123:F>',
        inline: false,
      },
      {
        name: 'Action Log',
        value: 'Reopened verification by <@admin-1> at <t:123:F>',
        inline: false,
      }
    );
    const message = existingNotification(adminChannel, embed);

    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-repair',
      metadata: {},
    });

    await manager.updateNotificationButtons(verificationEvent, VerificationStatus.PENDING);

    const editArgs = message.edit.mock.calls[0][0] as { embeds: EmbedBuilder[] };
    const fields = editArgs.embeds[0].data.fields ?? [];
    expect(fields.find((field) => field.name === 'Moderation Action Warning')).toBeUndefined();
    expect(fields.find((field) => field.name === 'Latest Admin Action')?.value).toContain(
      'Reopened verification'
    );
    expect(fields.find((field) => field.name === 'Action Log')?.value).toContain(
      'Reopened verification'
    );
  });

  it('updates the persistent admin notification with current CAPTCHA state', async () => {
    const { adminChannel } = getContext();

    const embed = new EmbedBuilder().setTitle('Suspicious User');
    const message = existingNotification(adminChannel, embed);
    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-captcha-state',
    });

    await expect(
      manager.updateCaptchaChallengePresentation(
        verificationEvent,
        buildCaptchaChallenge({
          status: CaptchaChallengeStatus.PASSED,
          passed_at: new Date('2026-09-02T01:00:00Z'),
          delivered_at: new Date('2026-09-02T00:01:00Z'),
        })
      )
    ).resolves.toBe(true);

    const editArgs = message.edit.mock.calls[0][0] as { embeds: EmbedBuilder[] };
    expect(editArgs.embeds[0].data.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Security Check',
          value: expect.stringContaining('Status: Passed'),
        }),
      ])
    );
  });

  it('updates notification buttons for verified status', async () => {
    const { adminChannel } = getContext();

    const message: MockMessage = { edit: jest.fn().mockResolvedValue(undefined) };
    adminChannel.messages.fetch.mockResolvedValue(message as unknown as Message<true>);

    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-4',
    });

    await manager.updateNotificationButtons(verificationEvent, VerificationStatus.VERIFIED);

    expect(message.edit).toHaveBeenCalledTimes(1);
    const editArgs = message.edit.mock.calls[0][0] as { components: unknown[] };
    const labels = extractLabels(editArgs.components);
    expect(labels).toEqual(['Reopen', 'History', 'Other Actions']);
  });

  it('identifies a committed trap receipt as a past case when logging and refreshing actions', async () => {
    const { adminChannel } = getContext();

    const message: MockMessage = {
      embeds: [new EmbedBuilder().setTitle('Open case').setDescription('Awaiting review')],
      edit: jest.fn().mockResolvedValue(undefined),
    };
    adminChannel.messages.fetch.mockResolvedValue(message as unknown as Message<true>);
    const manager = createManager();
    const event = buildVerificationEvent({
      notification_message_id: 'message-verified',
      status: VerificationStatus.VERIFIED,
      resolved_by: 'drasil:captcha',
      resolved_at: new Date('2026-06-12T15:04:12Z'),
      metadata: { captcha_resolution: { decision: 'restore', protocol_revision: 1 } },
    });
    await manager.logActionToMessage(event, AdminActionType.VERIFY, { id: 'drasil:captcha' });
    await manager.updateNotificationButtons(event, VerificationStatus.VERIFIED);
    expect(message.edit).toHaveBeenCalledTimes(2);
    for (const [args] of message.edit.mock.calls) {
      const embed = (args as { embeds: EmbedBuilder[] }).embeds[0];
      const resolution = embed.data.fields?.find((field) => field.name === 'Resolution')?.value;
      expect(resolution).toContain('<t:1781276652:F>');
      expect(resolution).toContain('Other cases and restrictions are unchanged.');
      expect(embed.data.description).toContain('this case');
    }
  });

  it('reapplies resolved case presentation while updating buttons', async () => {
    const { adminChannel } = getContext();

    const embed = new EmbedBuilder().setTitle('Suspicious User').setColor(0xff0000);
    const message = existingNotification(adminChannel, embed);

    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-verified',
      status: VerificationStatus.VERIFIED,
      resolved_by: 'admin-1',
      resolved_at: new Date('2026-06-12T15:04:12Z'),
    });

    await manager.updateNotificationButtons(verificationEvent, VerificationStatus.VERIFIED);

    const editArgs = message.edit.mock.calls[0][0] as { embeds: EmbedBuilder[] };
    const updatedEmbed = editArgs.embeds[0];
    const fields = updatedEmbed.data.fields ?? [];
    expect(updatedEmbed.data.title).toBe('Case Handled: Verified');
    expect(updatedEmbed.data.color).toBe(0x00ff00);
    expect(fields.find((field) => field.name === 'Resolution')?.value).toBe(
      'Verified by <@admin-1> at <t:1781276652:F>\nNo further moderator action is pending.'
    );
    expect(fields.find((field) => field.name === 'Latest Admin Action')?.value).toBe(
      'Verified by <@admin-1> at <t:1781276652:F>'
    );
  });

  it('logs action and adds a thread field for create thread', async () => {
    const { adminChannel } = getContext();

    const embed = new EmbedBuilder().setTitle('Suspicious User');
    const message = existingNotification(adminChannel, embed);

    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-5',
    });

    const thread = { url: 'https://discord.com/channels/thread-1' } as any;
    await manager.logActionToMessage(
      verificationEvent,
      AdminActionType.CREATE_THREAD,
      { id: 'admin-1' } as User,
      thread
    );

    const editArgs = message.edit.mock.calls[0][0] as { embeds: EmbedBuilder[] };
    const fields = editArgs.embeds[0].data.fields ?? [];
    const latestAction = fields.find((field) => field.name === 'Latest Admin Action');
    const threadField = fields.find((field) => field.name === 'Verification Thread');
    const actionLog = fields.find((field) => field.name === 'Action Log');

    expect(latestAction?.value).toContain('Created verification thread by <@admin-1> at <t:');
    expect(latestAction?.value).toContain(':F>');
    expect(threadField?.value).toContain('Click here to view the thread');
    expect(actionLog).toBeUndefined();
  });

  it('updates the admin notification with concise thread analysis details', async () => {
    const { adminChannel } = getContext();

    const embed = new EmbedBuilder().setTitle('Suspicious User');
    const message = existingNotification(adminChannel, embed);

    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-6',
    });

    await manager.updateVerificationThreadAnalysis(
      verificationEvent,
      {
        result: 'needs_review',
        confidence: 0.65,
        summary:
          'Response is very brief and vague, with a honeypot role hit that warrants manual review.',
        reasonCodes: ['honeypot_role', 'vague_response'],
        legitimacySignals: ['Mentions members by name', 'Answers in first person'],
        suspicionSignals: ['Honeypot role assigned', 'Vague involvement explanation'],
        recommendedNextQuestion: 'Who invited you and what server topic brought you here?',
        recommendedAction: 'manual_review',
        model: GPT_PROFILE_MODEL,
        promptVersion: 'verification-thread-legitimacy-v2',
        isFallback: false,
      },
      1
    );

    const analysisField = editedThreadAnalysis(message);

    expect(analysisField?.value).toBe(
      '**Needs review** (Medium confidence, 1 response reviewed)\n' +
        '**AI Assessment:** `Response is very brief and vague, with a honeypot role hit that warrants manual review.`\n' +
        '**Suggested action:** Manual review'
    );
    expect(analysisField?.value).not.toContain('needs_review');
    expect(analysisField?.value).not.toContain('manual_review');
    expect(analysisField?.value).not.toContain('Legitimacy:');
    expect(analysisField?.value).not.toContain('Suspicion:');
    expect(analysisField?.value).not.toContain('Suggested follow-up:');
  });

  it('keeps deterministic thread-analysis fallback copy outside the AI assessment style', async () => {
    const { adminChannel } = getContext();

    const embed = new EmbedBuilder().setTitle('Suspicious User');
    const message = existingNotification(adminChannel, embed);

    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      notification_message_id: 'message-6-fallback',
    });

    await manager.updateVerificationThreadAnalysis(
      verificationEvent,
      {
        result: 'needs_review',
        confidence: 0.1,
        summary: 'Thread analysis failed; review manually.',
        reasonCodes: ['ai_analysis_unavailable'],
        legitimacySignals: [],
        suspicionSignals: [],
        recommendedAction: 'manual_review',
        model: GPT_PROFILE_MODEL,
        promptVersion: 'verification-thread-legitimacy-v2',
        isFallback: true,
      },
      1
    );

    const analysisField = editedThreadAnalysis(message);

    expect(analysisField?.value).toBe('**Unavailable**\nThread analysis failed; review manually.');
    expect(analysisField?.value).not.toContain('AI Assessment:');
  });

  it('mirrors verification-thread user replies into the private evidence thread', async () => {
    const evidenceThread = { send: jest.fn().mockResolvedValue({}) };
    const imageBytes = Uint8Array.from([1, 2, 3]);
    const fetchImage = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      arrayBuffer: jest.fn().mockResolvedValue(imageBytes.buffer),
    } as unknown as Response);
    const client = {
      channels: {
        fetch: jest.fn().mockResolvedValue(evidenceThread),
      },
    };
    const manager = createManager(client as any);
    const message = {
      id: 'msg-1',
      channelId: 'thread-1',
      content: 'I joined for weekly races. ```not a real fence```',
      url: 'https://discord.com/channels/guild-1/thread-1/msg-1',
      author: { id: 'user-1', username: 'runner', tag: 'runner#0001' },
      attachments: new Collection<string, any>([
        [
          'attachment-1',
          {
            id: 'attachment-1',
            name: 'proof.png',
            url: 'https://cdn.example/proof.png',
            proxyURL: 'https://media.discordapp.net/proof.png',
            contentType: 'image/png',
            size: imageBytes.byteLength,
          },
        ],
      ]),
    } as Message;

    const mirrored = await manager.mirrorVerificationThreadMessageToEvidenceThread(
      buildVerificationEvent({ private_evidence_thread_id: 'evidence-thread-1' }),
      message
    );

    expect(mirrored).toBe(true);
    expect(client.channels.fetch).toHaveBeenCalledWith('evidence-thread-1');
    expect(fetchImage).toHaveBeenCalledWith('https://media.discordapp.net/proof.png');
    expect(evidenceThread.send).toHaveBeenCalledWith({
      content:
        'Support-check reply from <@user-1> (runner#0001).\n' +
        'Source: https://discord.com/channels/guild-1/thread-1/msg-1\n\n' +
        "```\nI joined for weekly races. ''' not a real fence''' \n```\n\n" +
        'Attachments:\n' +
        '- proof.png (copied below as a spoilered image)',
      files: [{ attachment: Buffer.from(imageBytes), name: 'SPOILER_proof.png' }],
      allowedMentions: { parse: [], roles: [], users: [], repliedUser: false },
    });
    fetchImage.mockRestore();
  });

  it('displays fallback GPT diagnostics as unavailable', async () => {
    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection({
      reasons: ['Suspicious content', 'Risk analysis unavailable; review manually'],
      gptAnalysis: {
        result: 'OK',
        confidence: 0.1,
        reasons: ['Risk analysis unavailable; review manually'],
        reasonCodes: ['ai_analysis_unavailable'],
        primarySignal: 'none',
        summary: 'Risk analysis returned incomplete output; review manually.',
        model: GPT_PROFILE_MODEL,
        promptVersion: GPT_PROFILE_PROMPT_VERSION,
        isFallback: true,
      },
    });
    const aiField = await sentRiskAnalysis(member, detectionResult, 'message-8');

    expect(aiField?.value).toBe(
      '**Unavailable**\nRisk analysis returned incomplete output; review manually.'
    );
  });

  it('omits overlong risk-analysis prose instead of truncating it with ellipses', async () => {
    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection({
      gptAnalysis: {
        result: 'SUSPICIOUS',
        confidence: 0.91,
        reasons: ['Risk analysis flagged recent message context as suspicious'],
        reasonCodes: ['suspicious_keyword'],
        primarySignal: 'message_content',
        summary: 'Verbose diagnostic sentence. '.repeat(80),
        model: GPT_PROFILE_MODEL,
        promptVersion: GPT_PROFILE_PROMPT_VERSION,
        isFallback: false,
      },
    });
    const riskField = await sentRiskAnalysis(member, detectionResult, 'message-9');

    expect(riskField?.value.length).toBeLessThanOrEqual(1024);
    expect(riskField?.value).toContain('**Suspicious** (High confidence)');
    expect(riskField?.value).not.toContain('...');
  });

  it('preserves persisted thread analysis when rebuilding the embed', async () => {
    const { adminChannel } = getContext();

    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection();
    const message: MockMessage = {
      id: 'message-7',
      embeds: [new EmbedBuilder().setTitle('Suspicious User')],
      edit: jest.fn().mockResolvedValue(undefined),
    };
    adminChannel.messages.fetch.mockResolvedValue(message as unknown as Message<true>);

    const manager = createManager();
    const verificationEvent = buildVerificationEvent({
      thread_id: 'thread-1',
      notification_message_id: 'message-7',
      metadata: {
        thread_analysis: {
          analyzedMessageIds: ['msg-1'],
          latestAnalysis: {
            result: 'OK',
            confidence: 0.72,
            summary: 'Responses match what legitimate users normally say here.',
            analyzedMessageCount: 2,
          },
        },
      },
    });

    await manager.upsertSuspiciousUserNotification(member, detectionResult, verificationEvent);

    const analysisField = editedThreadAnalysis(message);

    expect(analysisField?.value).toContain(
      '**Likely legitimate** (Medium confidence, 2 responses reviewed)'
    );
    expect(analysisField?.value).not.toContain('likely_legitimate');
    expect(analysisField?.value).toContain(
      'Responses match what legitimate users normally say here.'
    );
  });
});
