import { createTracingRecorder } from '../fakes/recordingTracing';
import { Client, User, type GuildMember } from 'discord.js';

import { DetectionType, type ServerSettings } from '../../repositories/types';
import {
  buildMember,
  setupSecurityActions,
  enableDetectionTestMode,
  testModeExclusion,
} from './securityActionServiceTestHarness';

function openCaseRecommendation(input: {
  confidence: number;
  summary: string;
  reason: string;
  concern: string;
}) {
  return {
    result: 'likely_abusive',
    confidence: input.confidence,
    summary: input.summary,
    reasonCodes: [input.reason],
    evidenceCategories: ['report_text'],
    concerns: [input.concern],
    recommendedAction: 'open_case',
    analyzedImageCount: 0,
    model: 'gpt-4o-mini',
    promptVersion: 'report-triage-v1',
    isFallback: false,
  };
}

function openCaseIntakeSettings(): ServerSettings {
  return {
    report_intake_confirmed_response_mode: 'open_case',
    report_ai_triage_enabled: true,
    report_ai_analyze_text: true,
    report_ai_max_action: 'open_case',
    report_ai_open_case_threshold: 0.85,
  };
}

describe('SecurityActionService (unit)', () => {
  const {
    getContext,
    buildService,
    buildWithoutGpt,
    expectNoCaseThreads,
    expectReportAlertWithoutAi,
    expectKickWithLifecycle,
  } = setupSecurityActions();

  async function expectIntakeFallbackWarning(member: GuildMember, intakeId: string) {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await buildService().handleConfirmedReportIntake(member, { id: 'reporter-intake' } as User, {
        reason: 'intake evidence summary',
        intakeId,
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('falling back to observed_alert')
      );
    } finally {
      warnSpy.mockRestore();
    }
  }

  it('posts an observed alert for user report without opening a case', async () => {
    const {
      notificationManager,
      detectionEventsRepository,
      verificationEventRepository,
      userModerationService,
    } = getContext();

    const guildId = 'guild-3';
    const userId = 'user-3';
    const reporterId = 'reporter-1';
    const member = buildMember(guildId, userId);

    const service = buildWithoutGpt();

    await service.handleUserReport(member, { id: reporterId } as User, 'reported');

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(1);
    expect(detectionEvents[0].detection_type).toBe(DetectionType.USER_REPORT);
    expect(detectionEvents[0].metadata).toMatchObject({
      type: 'user_report',
      reporterId,
      content: 'reported',
    });

    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvents).toHaveLength(0);
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expectNoCaseThreads();
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({
        triggerSource: DetectionType.USER_REPORT,
        triggerContent: 'reported',
      })
    );
  });

  it('excludes user reports from accounting in detection test mode', async () => {
    const { detectionEventsRepository } = getContext();

    const restoreDetectionMode = enableDetectionTestMode('report-test-run');
    const guildId = 'guild-report-test-mode';
    const userId = 'user-report-test-mode';
    const member = buildMember(guildId, userId);

    try {
      await buildService().handleUserReport(
        member,
        { id: 'reporter-test-mode' } as User,
        'reported'
      );

      const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
      expect(detectionEvents).toHaveLength(1);
      expect(detectionEvents[0].metadata).toMatchObject({
        type: 'user_report',
        ...testModeExclusion('report-test-run'),
      });
      await expect(
        detectionEventsRepository.findCountedByServerAndUser(guildId, userId)
      ).resolves.toHaveLength(0);
    } finally {
      restoreDetectionMode();
    }
  });

  it('stores enabled report AI triage as sanitized detection metadata and notification context', async () => {
    const {
      serverRepository,
      gptService,
      detectionEventsRepository,
      notificationManager,
      userModerationService,
    } = getContext();

    const guildId = 'guild-report-ai';
    const userId = 'user-report-ai';
    const reporterId = 'reporter-ai';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        report_ai_triage_enabled: true,
        report_ai_analyze_text: true,
        report_ai_max_action: 'hints',
      },
    });
    gptService.analyzeReportEvidence.mockResolvedValue(
      openCaseRecommendation({
        confidence: 0.96,
        summary: 'Report text indicates targeted abuse.',
        reason: 'harassment',
        concern: 'Likely targeted abuse',
      })
    );

    await buildService().handleUserReport(member, { id: reporterId } as User, 'targeted abuse');

    expect(gptService.analyzeReportEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: guildId,
        targetUserId: userId,
        reporterId,
        reportReason: 'targeted abuse',
      })
    );
    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents[0].metadata).toMatchObject({
      report_ai: {
        result: 'likely_abusive',
        recommendedAction: 'manual_review',
      },
    });
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({
        reportAiAnalysis: expect.objectContaining({
          result: 'likely_abusive',
          recommendedAction: 'manual_review',
        }),
      })
    );
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
  });

  it('caps report AI recommendations by configured thresholds without taking action', async () => {
    const {
      serverRepository,
      gptService,
      detectionEventsRepository,
      userModerationService,
      threadManager,
    } = getContext();

    const guildId = 'guild-report-ai-threshold';
    const userId = 'user-report-ai-threshold';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        report_ai_triage_enabled: true,
        report_ai_analyze_text: true,
        report_ai_max_action: 'open_case',
        report_ai_open_case_threshold: 0.85,
      },
    });
    gptService.analyzeReportEvidence.mockResolvedValue(
      openCaseRecommendation({
        confidence: 0.9,
        summary: 'Report text indicates targeted abuse.',
        reason: 'harassment',
        concern: 'Likely targeted abuse',
      })
    );

    await buildService().handleUserReport(member, { id: 'reporter-threshold' } as User, 'abuse');

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents[0].metadata).toMatchObject({
      report_ai: {
        recommendedAction: 'open_case',
      },
    });
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
  });

  it('continues storing user reports when report AI analysis fails', async () => {
    const { serverRepository, gptService } = getContext();

    const guildId = 'guild-report-ai-fails';
    const userId = 'user-report-ai-fails';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        report_ai_triage_enabled: true,
        report_ai_analyze_text: true,
      },
    });
    gptService.analyzeReportEvidence.mockRejectedValueOnce(new Error('OpenAI unavailable'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await expect(
        buildService().handleUserReport(member, { id: 'reporter-ai-fails' } as User, 'reported')
      ).resolves.toBe(true);
    } finally {
      warnSpy.mockRestore();
    }

    await expectReportAlertWithoutAi(guildId, userId, member);
  });

  it('opens a user-facing case for confirmed report intake when configured and report AI meets threshold', async () => {
    const {
      serverRepository,
      gptService,
      detectionEventsRepository,
      threadManager,
      notificationManager,
      userModerationService,
    } = getContext();

    const guildId = 'guild-intake-open-case';
    const userId = 'user-intake-open-case';
    const reporterId = 'reporter-intake-open-case';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: openCaseIntakeSettings(),
    });
    gptService.analyzeReportEvidence.mockResolvedValueOnce(
      openCaseRecommendation({
        confidence: 0.9,
        summary: 'Report evidence needs moderator case review.',
        reason: 'harassment',
        concern: 'Likely targeted abuse',
      })
    );

    await buildService().handleConfirmedReportIntake(member, { id: reporterId } as User, {
      reason: 'intake evidence summary',
      intakeId: 'intake-open-case',
    });

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents[0].metadata).toMatchObject({
      source: 'report_intake',
      reportIntakeId: 'intake-open-case',
      report_ai: { recommendedAction: 'open_case' },
    });
    expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).toHaveBeenCalled();
    expect(notificationManager.upsertObservedDetectionNotification).not.toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
  });

  it('warns when confirmed report intake escalation is blocked by report AI max action', async () => {
    const { serverRepository, gptService, notificationManager, threadManager } = getContext();

    const guildId = 'guild-intake-max-action-hints';
    const userId = 'user-intake-max-action-hints';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        report_intake_confirmed_response_mode: 'open_case',
        report_ai_triage_enabled: true,
        report_ai_analyze_text: true,
        report_ai_max_action: 'hints',
        report_ai_open_case_threshold: 0.85,
      },
    });
    gptService.analyzeReportEvidence.mockResolvedValueOnce(
      openCaseRecommendation({
        confidence: 0.9,
        summary: 'Report evidence would otherwise meet case threshold.',
        reason: 'harassment',
        concern: 'Likely targeted abuse',
      })
    );
    await expectIntakeFallbackWarning(member, 'intake-max-action-hints');

    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalled();
    expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
  });

  it('opens a confirmed report intake only when configured and report AI meets open-case threshold', async () => {
    const {
      serverRepository,
      gptService,
      userModerationService,
      threadManager,
      notificationManager,
    } = getContext();

    const guildId = 'guild-intake-open-case-threshold';
    const userId = 'user-intake-open-case-threshold';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: openCaseIntakeSettings(),
    });
    gptService.analyzeReportEvidence.mockResolvedValueOnce(
      openCaseRecommendation({
        confidence: 0.96,
        summary: 'Report evidence meets configured open-case threshold.',
        reason: 'harassment',
        concern: 'Likely targeted abuse',
      })
    );

    await buildService().handleConfirmedReportIntake(member, { id: 'reporter-intake' } as User, {
      reason: 'intake evidence summary',
      intakeId: 'intake-open-case-threshold',
    });

    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(threadManager.createVerificationThread).toHaveBeenCalled();
    expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
    expect(notificationManager.upsertObservedDetectionNotification).not.toHaveBeenCalled();
  });

  it('auto-kicks confirmed report intake only when kick policy and strict report analysis allow it', async () => {
    const {
      serverRepository,
      gptService,
      detectionEventsRepository,
      userModerationService,
      threadManager,
      notificationManager,
    } = getContext();

    const guildId = 'guild-intake-kick';
    const userId = 'user-intake-kick';
    const member = buildMember(guildId, userId);
    const botUser = { id: 'bot-1' } as User;
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        report_intake_confirmed_response_mode: 'kick',
        report_intake_auto_kick_enabled: true,
        auto_kick_min_confidence_threshold: 95,
        report_ai_triage_enabled: true,
        report_ai_analyze_text: true,
        report_ai_max_action: 'open_case',
      },
    });
    gptService.analyzeReportEvidence.mockResolvedValueOnce(
      openCaseRecommendation({
        confidence: 0.96,
        summary: 'Report evidence shows a high-confidence compromise scam.',
        reason: 'scam',
        concern: 'Likely compromised account scam',
      })
    );

    await buildService({ user: botUser } as Client).handleConfirmedReportIntake(
      member,
      { id: 'reporter-intake' } as User,
      {
        reason: 'intake evidence summary',
        intakeId: 'intake-kick',
      }
    );

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expectKickWithLifecycle(member, botUser, detectionEvents[0].id);
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
    expect(notificationManager.upsertObservedDetectionNotification).not.toHaveBeenCalled();
  });

  it('falls back to observed alert when report intake kick route is configured but policy is disabled', async () => {
    const { serverRepository, gptService, userModerationService, notificationManager } =
      getContext();

    const guildId = 'guild-intake-kick-disabled';
    const userId = 'user-intake-kick-disabled';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        report_intake_confirmed_response_mode: 'kick',
        report_intake_auto_kick_enabled: false,
        report_ai_triage_enabled: true,
        report_ai_analyze_text: true,
        report_ai_max_action: 'open_case',
      },
    });
    gptService.analyzeReportEvidence.mockResolvedValueOnce(
      openCaseRecommendation({
        confidence: 0.99,
        summary: 'Report evidence would otherwise meet kick threshold.',
        reason: 'scam',
        concern: 'Likely compromised account scam',
      })
    );
    await expectIntakeFallbackWarning(member, 'intake-kick-disabled');

    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalled();
  });

  it('records completion proof only after confirmed intake routing and validates its binding', async () => {
    const { notificationManager, detectionEventsRepository } = getContext();

    const member = buildMember('receipt-guild', 'receipt-target');
    const service = buildService();
    notificationManager.upsertObservedDetectionNotification.mockResolvedValueOnce(null);
    const report = {
      intakeId: 'receipt-intake',
      submissionToken: 'receipt-token',
      reason: 'Synthetic evidence',
    };
    await expect(
      service.handleConfirmedReportIntake(member, { id: 'reporter' } as User, report)
    ).rejects.toThrow();
    expect(await detectionEventsRepository.findByReportIntakeId(report.intakeId)).not.toBeNull();
    expect(
      await service.hasConfirmedReportIntakeReceipt(
        report.intakeId,
        member.id,
        report.submissionToken,
        member.guild.id
      )
    ).toBe(false);
    await service.handleConfirmedReportIntake(member, { id: 'reporter' } as User, report);
    expect(
      await service.hasConfirmedReportIntakeReceipt(
        report.intakeId,
        member.id,
        report.submissionToken,
        member.guild.id
      )
    ).toBe(true);
    expect(
      await service.hasConfirmedReportIntakeReceipt(
        report.intakeId,
        member.id,
        'other-token',
        member.guild.id
      )
    ).toBe(false);
    expect(
      await service.hasConfirmedReportIntakeReceipt(
        report.intakeId,
        member.id,
        report.submissionToken,
        'other-guild'
      )
    ).toBe(false);
  });

  it('does not create duplicate detection events when confirmed report intake submission is retried', async () => {
    const { detectionEventsRepository } = getContext();

    const guildId = 'guild-intake-retry';
    const userId = 'user-intake-retry';
    const intakeId = 'intake-retry';
    const member = buildMember(guildId, userId);
    const service = buildService();

    await service.handleConfirmedReportIntake(member, { id: 'reporter-intake' } as User, {
      reason: 'intake evidence summary',
      intakeId,
    });
    await service.handleConfirmedReportIntake(member, { id: 'reporter-intake' } as User, {
      reason: 'intake evidence summary',
      intakeId,
    });

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(1);
    expect(detectionEvents[0].metadata).toMatchObject({ reportIntakeId: intakeId });
  });

  it('fails user report submission when the observed alert cannot be delivered', async () => {
    const { notificationManager, detectionEventsRepository, threadManager } = getContext();

    const guildId = 'guild-report-alert-fails';
    const userId = 'user-report-alert-fails';
    const reporterId = 'reporter-alert-fails';
    const member = buildMember(guildId, userId);
    notificationManager.upsertObservedDetectionNotification.mockResolvedValueOnce(null);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(
        buildService().handleUserReport(member, { id: reporterId } as User, 'reported')
      ).rejects.toThrow('Failed to send or update report observed alert');
    } finally {
      consoleError.mockRestore();
    }

    expect(await detectionEventsRepository.findByServerAndUser(guildId, userId)).toHaveLength(1);
    expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
  });

  it('reuses confirmed intake detections under the same session without making new generations', async () => {
    const { serverRepository } = getContext();

    const recorder = createTracingRecorder();
    try {
      const member = buildMember('intake-guild', 'intake-target');
      await serverRepository.upsertByGuildId(member.guild.id, {
        settings: { report_ai_triage_enabled: false },
      });
      const service = buildService();
      for (let i = 0; i < 2; i++)
        await service.handleConfirmedReportIntake(member, { id: 'reporter' } as User, {
          reason: 'test',
          intakeId: 'intake-trace',
        });
      const roots = recorder.spans.filter((span) => span.name === 'report-moderation');
      expect(roots).toHaveLength(2);
      expect(roots[0].spanContext().traceId).not.toBe(roots[1].spanContext().traceId);
      expect(
        roots.every((span) => span.attributes['session.id'] === 'development:intake:intake-trace')
      ).toBe(true);
      expect(roots[1].attributes['langfuse.observation.metadata.detection_reused']).toBe('true');
      expect(recorder.spans.filter((span) => span.name === 'persist-result')).toHaveLength(1);
      expect(
        recorder.spans.some((span) => span.attributes['langfuse.observation.type'] === 'generation')
      ).toBe(false);
    } finally {
      await recorder.shutdown();
    }
  });
});
