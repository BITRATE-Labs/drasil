import {
  SUBJECT_EVIDENCE_MESSAGE_ID_LIMIT,
  VerificationEventRepository,
} from '../../repositories/VerificationEventRepository';
import { DetectionType } from '../../repositories/types';
import {
  setupCaptchaChallenges,
  describeIntegration,
} from './captchaChallengeRepositoryTestHarness';

describeIntegration('CaptchaChallengeRepository (integration)', () => {
  const { getContext, createCase } = setupCaptchaChallenges();

  it('increments case revision only when new evidence is linked', async () => {
    const { prisma } = getContext();

    const { detections, verification } = await createCase(
      'guild-captcha-revision',
      'user-captcha-revision'
    );
    const added = await detections.create({
      server_id: verification.server_id,
      user_id: verification.user_id,
      detection_type: DetectionType.REJOIN_AFTER_KICK,
      confidence: 1,
      reasons: ['Rejoined'],
      detected_at: new Date(),
    });

    await detections.linkToVerificationEvent(added.id, verification.id);
    await detections.linkToVerificationEvent(added.id, verification.id);

    await expect(
      prisma.verification_events.findUnique({ where: { id: verification.id } })
    ).resolves.toEqual(expect.objectContaining({ case_revision: 1 }));
  });

  it('increments case revision once for each newly accepted subject message', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-subject-evidence',
      'user-captcha-subject-evidence'
    );
    const verifications = new VerificationEventRepository(prisma);

    await expect(
      verifications.recordSubjectCaseEvidence(verification.id, 'message-1')
    ).resolves.toEqual(
      expect.objectContaining({
        case_revision: 1,
        metadata: expect.objectContaining({
          subject_evidence_message_ids: ['message-1'],
        }),
      })
    );
    await expect(
      verifications.recordSubjectCaseEvidence(verification.id, 'message-1')
    ).resolves.toBeNull();
    await expect(
      verifications.recordSubjectCaseEvidence(verification.id, 'message-2')
    ).resolves.toEqual(expect.objectContaining({ case_revision: 2 }));
  });

  it('serializes concurrent subject evidence without losing accepted message IDs', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-subject-evidence-concurrent',
      'user-captcha-subject-evidence-concurrent'
    );
    const verifications = new VerificationEventRepository(prisma);

    const results = await Promise.all([
      verifications.recordSubjectCaseEvidence(verification.id, 'message-concurrent-1'),
      verifications.recordSubjectCaseEvidence(verification.id, 'message-concurrent-2'),
    ]);
    const updated = await prisma.verification_events.findUniqueOrThrow({
      where: { id: verification.id },
    });
    const storedMessageIds = (updated.metadata as { subject_evidence_message_ids?: unknown })
      .subject_evidence_message_ids;

    expect(results).toEqual([expect.anything(), expect.anything()]);
    expect(updated.case_revision).toBe(2);
    expect(storedMessageIds).toEqual(
      expect.arrayContaining(['message-concurrent-1', 'message-concurrent-2'])
    );
    await expect(
      Promise.all([
        verifications.recordSubjectCaseEvidence(verification.id, 'message-concurrent-1'),
        verifications.recordSubjectCaseEvidence(verification.id, 'message-concurrent-2'),
      ])
    ).resolves.toEqual([null, null]);
    await expect(
      prisma.verification_events.findUniqueOrThrow({ where: { id: verification.id } })
    ).resolves.toEqual(expect.objectContaining({ case_revision: 2 }));
  });

  it('bounds remembered subject message IDs while preserving the newest entries', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-subject-evidence-bound',
      'user-captcha-subject-evidence-bound'
    );
    const existingMessageIds = Array.from(
      { length: SUBJECT_EVIDENCE_MESSAGE_ID_LIMIT },
      (_, index) => `message-${index}`
    );
    await prisma.verification_events.update({
      where: { id: verification.id },
      data: { metadata: { subject_evidence_message_ids: existingMessageIds } },
    });
    const verifications = new VerificationEventRepository(prisma);

    const updated = await verifications.recordSubjectCaseEvidence(verification.id, 'message-new');
    const storedMessageIds = (updated?.metadata as { subject_evidence_message_ids?: unknown })
      .subject_evidence_message_ids;

    expect(storedMessageIds).toHaveLength(SUBJECT_EVIDENCE_MESSAGE_ID_LIMIT);
    expect(storedMessageIds).toEqual([...existingMessageIds.slice(1), 'message-new']);
  });
});
