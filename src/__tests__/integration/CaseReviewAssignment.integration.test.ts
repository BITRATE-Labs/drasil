import type { GuildMember } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import { RoleQuarantineService } from '../../services/RoleQuarantineService';
import {
  canTakeReview,
  caseReviewFacts,
  pendingCaseReviews,
  REVIEW_DELAY,
} from '../../utils/caseReviewQueue';
import { getCaseReviewReminderSettings } from '../../utils/caseReviewReminderSettings';
import { InMemoryRoleQuarantineSnapshotRepository } from '../fakes/inMemoryRepositories';
import { ServerMemberRepository } from '../../repositories/ServerMemberRepository';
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

  it('does not consume a new screening episode or overwrite an existing delivery', async () => {
    const { prisma } = await arrange();
    const members = new ServerMemberRepository(prisma);
    const older = new Date('2026-12-01T12:00:00Z');
    const current = new Date('2026-12-02T12:00:00Z');
    await prisma.server_members.create({
      data: {
        server_id: serverId,
        user_id: userId,
        discord_member_pending: true,
        discord_member_pending_since: current,
      },
    });
    const mark = (pendingSince: Date, sentAt = deadline) =>
      members.markDiscordMemberPendingDigestSent(serverId, [{ userId, pendingSince }], sentAt);
    expect(await mark(older)).toBe(0);
    expect(await mark(current)).toBe(1);
    expect(await mark(current, new Date(deadline.getTime() + 1000))).toBe(0);
    expect(
      (await members.findByServerAndUser(serverId, userId))?.discord_member_pending_digest_sent_at
    ).toEqual(deadline);
  });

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

  it('rejects a combined moderation operation already present at preview', async () => {
    const { repository, event } = await arrange();
    const busy = await repository.patchMetadata(event.id, {
      active_moderation_operation: { id: 'busy' },
    });
    expect(await repository.scheduleCaseReview(busy!, 'mod-one', deadline)).toBeNull();
    expect((await repository.findById(event.id))?.review_after).toBeNull();
  });

  it('retains a claimed review when a late role update uses a snapshot taken before the claim', async () => {
    const { repository, event } = await arrange();
    const role = {
      id: 'gained',
      name: 'gained',
      position: 1,
      managed: true,
      tags: {},
      permissions: { bitfield: 0n },
    };
    const member = (gained: boolean): GuildMember =>
      ({
        id: userId,
        guild: {
          id: serverId,
          members: { me: { roles: { highest: { position: 10, comparePositionTo: () => 1 } } } },
        },
        roles: { cache: new Map(gained ? [[role.id, role]] : []) },
      }) as unknown as GuildMember;
    const service = new RoleQuarantineService(
      {
        getServerConfig: jest.fn().mockResolvedValue({
          case_role_id: 'case',
          settings: { role_quarantine_mode: 'audit_only' },
        }),
      } as unknown as IConfigService,
      new InMemoryRoleQuarantineSnapshotRepository(),
      repository
    );
    expect(await repository.scheduleCaseReview(event, 'mod-one', deadline)).not.toBeNull();
    await service.enforceActiveCaseRoleUpdate(member(false), member(true), event);
    expect(await repository.findById(event.id)).toMatchObject({
      review_after: deadline,
      updated_at: event.updated_at,
      case_revision: event.case_revision,
      metadata: {
        ...metadata,
        review_owner_id: 'mod-one',
        active_case_role_updates: [expect.objectContaining({ added_role_ids: ['gained'] })],
      },
    });
  });

  it('keeps a claimed older reply waiting until its deadline or a genuinely new reply', async () => {
    const { prisma, repository, event } = await arrange();
    const now = Date.now();
    const settings = getCaseReviewReminderSettings({});
    const oldReply = new Date(now - 2 * REVIEW_DELAY);
    const history = {
      ...metadata.support_thread_reminder,
      userRespondedAt: oldReply.toISOString(),
    };
    await prisma.verification_events.update({
      where: { id: event.id },
      data: {
        created_at: new Date(now - 5 * REVIEW_DELAY),
        metadata: { ...metadata, support_thread_reminder: history },
      },
    });
    const original = await repository.recordSubjectCaseEvidence(event.id, 'aged', oldReply);
    const [review] = pendingCaseReviews(serverId, [original!], settings, now).actionable;
    expect(canTakeReview(review)).toBe(true);
    const due = new Date(now + REVIEW_DELAY);
    const assigned = await repository.scheduleCaseReview(original!, 'mod-one', due);
    const scheduled = pendingCaseReviews(serverId, [assigned!], settings, due.getTime() - 1);
    expect(scheduled.actionable).toHaveLength(0);
    expect(scheduled.waiting[0]).toMatchObject({
      reason: 'scheduled',
      item: { ownerId: 'mod-one' },
    });
    expect(
      pendingCaseReviews(serverId, [assigned!], settings, due.getTime()).actionable[0].reason
    ).toBe('overdue');

    const nextReply = new Date(now + 1000);
    const updated = await repository.recordSubjectCaseEvidence(event.id, 'new', nextReply);
    const [next] = pendingCaseReviews(
      serverId,
      [updated!],
      settings,
      nextReply.getTime()
    ).actionable;
    expect(next).toMatchObject({
      reason: 'reply',
      dueAt: due.getTime(),
      item: { activityAt: nextReply.getTime(), ownerId: 'mod-one' },
    });
    expect(updated?.metadata).toMatchObject({ support_thread_reminder: history });
  });

  it('starts a new review on reopen and only prioritizes evidence from that episode', async () => {
    const { repository, event } = await arrange();
    const now = Date.now();
    const reminders = {
      ...metadata.support_thread_reminder,
      userRespondedAt: new Date(now - 60000).toISOString(),
    };
    await repository.patchMetadata(event.id, { support_thread_reminder: reminders });
    await repository.recordSubjectCaseEvidence(event.id, 'before');
    await repository.update(event.id, { status: VerificationStatus.VERIFIED });
    const reopened = await repository.reopen(event.id);
    const settings = getCaseReviewReminderSettings({});
    expect(reopened?.metadata).toMatchObject({
      support_thread_reminder: reminders,
      subject_evidence_message_ids: ['before'],
    });
    expect(caseReviewFacts(reopened!, settings, Date.now()).activity).toBeUndefined();
    expect(await repository.recordSubjectCaseEvidence(event.id, 'before')).toBeNull();
    const next = await repository.recordSubjectCaseEvidence(event.id, 'after');
    expect(caseReviewFacts(next!, settings, Date.now()).activity).toBe('evidence');
    expect(next?.metadata).toMatchObject({
      support_thread_reminder: reminders,
      subject_evidence_message_ids: ['before', 'after'],
    });
    const replyAt = new Date();
    const reply = await repository.recordSubjectCaseEvidence(event.id, 'reply', replyAt);
    expect(caseReviewFacts(reply!, settings, replyAt.getTime())).toMatchObject({
      activity: 'reply',
      activityAt: replyAt.getTime(),
    });
    expect(reply?.metadata).toMatchObject({ support_thread_reminder: reminders });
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
