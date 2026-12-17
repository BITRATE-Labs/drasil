import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
} from '../../repositories/types';
import {
  CASE_ATTENTION_ATTEMPT_PREFIX,
  CASE_ROLE_RELEASE_LEASE_MS,
  CASE_TERMINAL_ACTION_ATTEMPT_PREFIX,
} from '../../utils/caseRoleRelease';
import { setupAccountQuarantine, parkedCaseState } from './accountQuarantinePersistenceTestHarness';

const describeIntegration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

describeIntegration('compromised-account quarantine persistence (integration)', () => {
  const { getContext, pendingCase } = setupAccountQuarantine();

  async function incompleteQuarantine(serverId: string, userId: string) {
    const { verifications, verification } = await pendingCase(serverId, userId, 'target');
    await verifications.update(verification.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
    });
    return { verifications, verification };
  }

  it('atomically claims and reclaims an expired parked case-role release', async () => {
    const { prisma } = getContext();

    const serverId = 'guild-case-role-release-claim';
    const userId = 'user-case-role-release-claim';
    const { verifications, verification } = await pendingCase(serverId, userId, 'target');
    await verifications.update(verification.id, parkedCaseState('moderator-1'));

    const staleBefore = new Date(Date.now() - CASE_ROLE_RELEASE_LEASE_MS);
    await expect(
      verifications.claimCaseRoleRelease(
        verification.id,
        serverId,
        userId,
        'case-role-release:1',
        staleBefore
      )
    ).resolves.toEqual(
      expect.objectContaining({
        attention_state: CaseAttentionState.PARKED,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: 'case-role-release:1',
        quarantine_lease_renewed_at: expect.any(Date),
      })
    );
    await expect(
      verifications.claimCaseRoleRelease(
        verification.id,
        serverId,
        userId,
        'case-role-release:2',
        staleBefore
      )
    ).resolves.toBeNull();

    await prisma.verification_events.update({
      where: { id: verification.id },
      data: { quarantine_lease_renewed_at: staleBefore },
    });
    await expect(verifications.findExpiredCaseRoleReleases(staleBefore)).resolves.toEqual([
      expect.objectContaining({ id: verification.id }),
    ]);
    const reclaimed = await verifications.claimCaseRoleRelease(
      verification.id,
      serverId,
      userId,
      'case-role-release:2',
      staleBefore
    );
    expect(reclaimed).toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: 'case-role-release:2',
        quarantine_lease_renewed_at: expect.any(Date),
      })
    );
    await expect(
      verifications.completeCaseRoleRelease(
        verification.id,
        'case-role-release:wrong',
        'moderator-verify',
        new Date(),
        reclaimed?.metadata ?? {}
      )
    ).resolves.toBeNull();

    await verifications.update(
      verification.id,
      {
        status: VerificationStatus.BANNED,
        resolved_by: 'moderator-ban',
        resolved_at: new Date(),
      },
      { allowQuarantineOverride: true }
    );
    await expect(
      verifications.completeCaseRoleRelease(
        verification.id,
        'case-role-release:2',
        'moderator-verify',
        new Date(),
        reclaimed?.metadata ?? {}
      )
    ).resolves.toBeNull();
    await expect(
      verifications.rollbackCaseRoleRelease(verification.id, 'case-role-release:2')
    ).resolves.toBeNull();
    await expect(verifications.findById(verification.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.BANNED,
        resolved_by: 'moderator-ban',
      })
    );
  });

  it('atomically fences parked attention against verification release and recovers expiry', async () => {
    const { prisma } = getContext();

    const serverId = 'guild-parked-attention-claim';
    const userId = 'user-parked-attention-claim';
    const { verifications, verification } = await pendingCase(serverId, userId, 'target');
    await verifications.update(verification.id, parkedCaseState('moderator-1'));
    const attentionAttemptId = `${CASE_ATTENTION_ATTEMPT_PREFIX}1`;

    await expect(
      verifications.claimAccountQuarantineAttention(
        verification.id,
        serverId,
        userId,
        attentionAttemptId
      )
    ).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attentionAttemptId,
      })
    );
    await expect(
      verifications.claimCaseRoleRelease(
        verification.id,
        serverId,
        userId,
        'case-role-release:blocked',
        new Date(0)
      )
    ).resolves.toBeNull();

    const staleBefore = new Date();
    await prisma.verification_events.update({
      where: { id: verification.id },
      data: { quarantine_lease_renewed_at: new Date(0) },
    });
    await expect(verifications.findExpiredQuarantineAttempts(staleBefore)).resolves.toEqual([
      expect.objectContaining({ id: verification.id, quarantine_attempt_id: attentionAttemptId }),
    ]);
    await expect(
      verifications.recoverExpiredQuarantineAttempt(
        verification.id,
        attentionAttemptId,
        staleBefore,
        {
          attention_state: CaseAttentionState.PARKED,
          containment_status: CaseContainmentStatus.CONTAINED,
        }
      )
    ).resolves.toEqual(
      expect.objectContaining({
        attention_state: CaseAttentionState.PARKED,
        containment_status: CaseContainmentStatus.CONTAINED,
        quarantine_attempt_id: null,
      })
    );
    await expect(
      verifications.claimCaseRoleRelease(
        verification.id,
        serverId,
        userId,
        'case-role-release:allowed',
        new Date(0)
      )
    ).resolves.toEqual(
      expect.objectContaining({ quarantine_attempt_id: 'case-role-release:allowed' })
    );
  });

  it('fences verification release for incomplete compromised-account cases', async () => {
    const serverId = 'guild-incomplete-release-claim';
    const userId = 'user-incomplete-release-claim';
    const { verifications, verification } = await incompleteQuarantine(serverId, userId);

    const firstAttemptId = 'case-role-release:incomplete-1';
    await expect(
      verifications.claimCaseRoleRelease(
        verification.id,
        serverId,
        userId,
        firstAttemptId,
        new Date(0)
      )
    ).resolves.toEqual(
      expect.objectContaining({
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: firstAttemptId,
      })
    );
    await expect(
      verifications.rollbackCaseRoleRelease(verification.id, firstAttemptId)
    ).resolves.toEqual(
      expect.objectContaining({
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.INCOMPLETE,
        quarantine_attempt_id: null,
      })
    );

    const secondAttemptId = 'case-role-release:incomplete-2';
    const claimed = await verifications.claimCaseRoleRelease(
      verification.id,
      serverId,
      userId,
      secondAttemptId,
      new Date(0)
    );
    await expect(
      verifications.completeVerificationRelease(
        [
          {
            id: verification.id,
            metadata: claimed?.metadata ?? verification.metadata,
            requiresCaseRoleReleaseClaim: true,
          },
        ],
        secondAttemptId,
        'moderator-verify',
        new Date()
      )
    ).resolves.toEqual([
      expect.objectContaining({
        id: verification.id,
        status: VerificationStatus.VERIFIED,
        quarantine_attempt_id: null,
      }),
    ]);
  });

  it('claims moderator attention for an incomplete compromised quarantine', async () => {
    const serverId = 'guild-incomplete-attention-claim';
    const userId = 'user-incomplete-attention-claim';
    const { verifications, verification } = await incompleteQuarantine(serverId, userId);
    const attemptId = `${CASE_ATTENTION_ATTEMPT_PREFIX}incomplete`;

    await expect(
      verifications.claimAccountQuarantineAttention(verification.id, serverId, userId, attemptId)
    ).resolves.toEqual(
      expect.objectContaining({
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      })
    );
  });

  it('rolls back every case when an atomic verification release conflicts', async () => {
    const { prisma } = getContext();

    const serverId = 'guild-atomic-verification-release';
    const userId = 'user-atomic-verification-release';
    const servers = new ServerRepository(prisma);
    const users = new UserRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    await servers.getOrCreateServer(serverId);
    await users.getOrCreateUser(userId, 'target');
    const parkedCase = await verifications.createFromDetection(
      null,
      serverId,
      userId,
      VerificationStatus.PENDING
    );
    const conflictingCase = await verifications.createFromDetection(
      null,
      serverId,
      userId,
      VerificationStatus.PENDING
    );
    await verifications.update(parkedCase.id, parkedCaseState('moderator-parked'));
    await verifications.claimCaseRoleRelease(
      parkedCase.id,
      serverId,
      userId,
      'case-role-release:atomic',
      new Date(0)
    );
    await verifications.update(conflictingCase.id, {
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: 'quarantine:concurrent',
      quarantine_lease_renewed_at: new Date(),
    });

    await expect(
      verifications.completeVerificationRelease(
        [
          {
            id: parkedCase.id,
            metadata: parkedCase.metadata,
            requiresCaseRoleReleaseClaim: true,
          },
          {
            id: conflictingCase.id,
            metadata: conflictingCase.metadata,
            requiresCaseRoleReleaseClaim: false,
          },
        ],
        'case-role-release:atomic',
        'moderator-verify',
        new Date()
      )
    ).resolves.toBeNull();
    await expect(verifications.findById(parkedCase.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: 'case-role-release:atomic',
      })
    );
    await expect(verifications.findById(conflictingCase.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        quarantine_attempt_id: 'quarantine:concurrent',
      })
    );
  });

  it('checks the approved case revision under lock before claiming any pending case', async () => {
    const { prisma } = getContext();

    const serverId = 'guild-reopened';
    const userId = 'user-reopened';
    await new ServerRepository(prisma).getOrCreateServer(serverId);
    await new UserRepository(prisma).getOrCreateUser(userId, 'terminal-target');
    const verifications = new VerificationEventRepository(prisma);
    const sibling = await verifications.createFromDetection(
      null,
      serverId,
      userId,
      VerificationStatus.PENDING
    );
    const approved = await verifications.createFromDetection(
      null,
      serverId,
      userId,
      VerificationStatus.PENDING
    );
    const expectedCase = { caseId: approved.id, revision: approved.case_revision };
    const attemptId = `${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}revision`;
    const ids = [sibling.id, approved.id];
    await verifications.update(approved.id, { status: VerificationStatus.VERIFIED });
    const reopened = await verifications.reopen(approved.id);
    expect(reopened?.case_revision).toBe(expectedCase.revision + 1);

    await expect(
      verifications.claimTerminalActions(ids, serverId, userId, attemptId, undefined, expectedCase)
    ).resolves.toBeNull();
    await expect(
      verifications.claimTerminalActions(
        [sibling.id],
        serverId,
        userId,
        attemptId,
        undefined,
        expectedCase
      )
    ).resolves.toBeNull();
    for (const id of ids) {
      expect(await verifications.findById(id)).toMatchObject({
        status: VerificationStatus.PENDING,
        quarantine_attempt_id: null,
      });
    }
    await expect(
      verifications.claimTerminalActions(ids, serverId, userId, attemptId, undefined, {
        caseId: approved.id,
        revision: expectedCase.revision + 1,
      })
    ).resolves.toHaveLength(2);
  });

  it('atomically completes parked and ordinary pending cases after a terminal action', async () => {
    const serverId = 'guild-terminal-action-claim';
    const userId = 'user-terminal-action-claim';
    const { verifications, verification } = await pendingCase(serverId, userId, 'terminal-target');
    const standardVerification = await verifications.createFromDetection(
      null,
      serverId,
      userId,
      VerificationStatus.PENDING
    );
    await verifications.update(verification.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      parked_at: new Date('2026-08-18T12:00:00.000Z'),
      parked_by: 'moderator-1',
    });
    const attemptId = `${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}integration`;

    const claimed = await verifications.claimTerminalActions(
      [standardVerification.id, verification.id],
      serverId,
      userId,
      attemptId
    );

    expect(claimed).toEqual([
      expect.objectContaining({
        id: standardVerification.id,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      }),
      expect.objectContaining({
        id: verification.id,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      }),
    ]);
    await expect(
      verifications.claimCaseRoleRelease(
        verification.id,
        serverId,
        userId,
        'case-role-release:competing',
        new Date(0)
      )
    ).resolves.toBeNull();

    const completions = [
      {
        id: standardVerification.id,
        metadata: {},
        requiresTerminalActionClaim: true,
      },
      {
        id: verification.id,
        metadata: {},
        requiresTerminalActionClaim: true,
      },
    ];
    await expect(
      verifications.completeTerminalActions(
        completions,
        `${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}wrong`,
        VerificationStatus.KICKED,
        'moderator-1',
        new Date('2026-08-18T12:01:00.000Z'),
        'terminal action'
      )
    ).resolves.toBeNull();
    await expect(verifications.findById(standardVerification.id)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.PENDING })
    );
    await expect(verifications.findById(verification.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        quarantine_attempt_id: attemptId,
      })
    );

    const completed = await verifications.completeTerminalActions(
      completions,
      attemptId,
      VerificationStatus.KICKED,
      'moderator-1',
      new Date('2026-08-18T12:01:00.000Z'),
      'terminal action'
    );
    expect(completed).toEqual([
      expect.objectContaining({
        id: standardVerification.id,
        status: VerificationStatus.KICKED,
      }),
      expect.objectContaining({
        id: verification.id,
        status: VerificationStatus.KICKED,
        quarantine_attempt_id: null,
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      }),
    ]);
  });

  it('rejects a stale member-left write after terminal completion', async () => {
    const serverId = 'guild-terminal-member-left-cas';
    const userId = 'user-terminal-member-left-cas';
    const { verifications, verification } = await pendingCase(serverId, userId, 'terminal-target');
    await verifications.update(verification.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
    });
    const attemptId = `${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}member-left-cas`;
    await expect(
      verifications.claimTerminalActions([verification.id], serverId, userId, attemptId)
    ).resolves.not.toBeNull();
    await expect(
      verifications.completeTerminalActions(
        [
          {
            id: verification.id,
            metadata: { terminal_completed: true },
            requiresTerminalActionClaim: true,
          },
        ],
        attemptId,
        VerificationStatus.KICKED,
        'moderator-1',
        new Date('2026-08-18T12:01:00.000Z'),
        'terminal action'
      )
    ).resolves.not.toBeNull();

    await expect(
      verifications.updatePendingAfterMemberLeft(verification.id, attemptId, {
        metadata: { membership_state: 'left_or_removed' },
      })
    ).resolves.toBeNull();
    await expect(verifications.findById(verification.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.KICKED,
        quarantine_attempt_id: null,
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        metadata: { terminal_completed: true },
      })
    );
  });
});
