import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  VerificationStatus,
} from '../../repositories/types';
import { getPrismaClient } from '../testDb';

const suite = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

suite('scheduling the next access review', () => {
  const serverId = 'review-guild';
  const userId = 'review-user';
  const deadline = new Date('2026-12-15T15:00:00Z');
  const metadata = {
    support_thread_reminder: { reminderCount: 1, lastReminderAt: '2026-12-10T12:00:00Z' },
    retained: true,
  };

  async function arrange() {
    const prisma = getPrismaClient();
    await new ServerRepository(prisma).getOrCreateServer(serverId);
    await new UserRepository(prisma).getOrCreateUser(userId, 'synthetic');
    const repository = new VerificationEventRepository(prisma);
    const created = await repository.createFromDetection(
      null,
      serverId,
      userId,
      VerificationStatus.PENDING,
      metadata
    );
    const event = await repository.findById(created.id);
    if (!event) throw new Error('Expected pending review');
    return { prisma, repository, event };
  }

  it('accepts only one racing moderator and preserves the user reminder clock and case revision', async () => {
    const { repository, event } = await arrange();
    const results = await Promise.all(
      ['mod-one', 'mod-two'].map((id) => repository.scheduleCaseReview(event, id, deadline))
    );
    const winners = results.filter(Boolean);
    expect(winners).toHaveLength(1);
    const current = await repository.findById(event.id);
    expect(current).toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        updated_at: event.updated_at,
        case_revision: event.case_revision,
        review_after: deadline,
        metadata: expect.objectContaining({
          ...metadata,
          review_owner_id: results[0] ? 'mod-one' : 'mod-two',
        }),
      })
    );
    expect(await repository.findReviewablePendingByServer(serverId)).toHaveLength(1);
    expect(await repository.scheduleCaseReview(current!, 'mod-three', deadline)).toBeNull();
    await repository.update(event.id, { status: VerificationStatus.VERIFIED });
    const reopened = await repository.reopen(event.id);
    expect(reopened?.review_after).toBeNull();
    expect(reopened?.metadata).not.toHaveProperty('review_owner_id');
  });

  it.each([
    { label: 'resolved', change: { status: VerificationStatus.VERIFIED } },
    { label: 'resolution timestamp', change: { resolved_at: new Date('2026-12-14T13:00:00Z') } },
    { label: 'parked', change: { attention_state: CaseAttentionState.PARKED } },
    { label: 'in progress', change: { containment_status: CaseContainmentStatus.IN_PROGRESS } },
    { label: 'revision', change: { case_revision: 1 } },
    { label: 'activity time', change: { updated_at: new Date('2026-12-12T01:00:00Z') } },
    {
      label: 'new failure without timestamp change',
      change: {
        metadata: {
          ...metadata,
          action_failures: [{ action: 'thread', message: 'failed', at: '2026-12-14T12:00:00Z' }],
        },
      },
    },
    {
      label: 'membership',
      change: { metadata: { ...metadata, membership_state: 'left_or_removed' } },
    },
  ])('rejects a stale control after a change to $label', async ({ change }) => {
    const { prisma, repository, event } = await arrange();
    await prisma.verification_events.update({ where: { id: event.id }, data: change });
    expect(await repository.scheduleCaseReview(event, 'mod-one', deadline)).toBeNull();
    expect((await repository.findById(event.id))?.review_after).toBeNull();
  });

  it('binds the exact guild and subject, and does not hide concurrent evidence', async () => {
    const { repository, event } = await arrange();
    expect(
      await repository.scheduleCaseReview({ ...event, server_id: 'other' }, 'mod-one', deadline)
    ).toBeNull();
    expect(
      await repository.scheduleCaseReview({ ...event, user_id: 'other' }, 'mod-one', deadline)
    ).toBeNull();
    await repository.recordSubjectCaseEvidence(event.id, 'new-evidence');
    expect(await repository.scheduleCaseReview(event, 'mod-one', deadline)).toBeNull();
    const current = await repository.findById(event.id);
    expect(current?.metadata).toMatchObject({ subject_evidence_message_ids: ['new-evidence'] });
    expect(current?.review_after).toBeNull();
  });
});
