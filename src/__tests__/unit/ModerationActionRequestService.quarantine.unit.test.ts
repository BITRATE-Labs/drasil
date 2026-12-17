import { ModerationActionRequestType } from '../../repositories/types';
import { buildAccountQuarantinePreviewFingerprint } from '../../utils/accountQuarantinePreview';
import {
  defaultAccountQuarantinePreview,
  accountQuarantinePreviewRequest,
  accountQuarantineExecuteRequest,
  completedAccountQuarantinePreviewRequest,
} from './moderationActionRequestServiceFixtures';
import { buildService } from './moderationActionRequestServiceTestHarness';

type Worker = ReturnType<typeof buildService>;

function expectNoQuarantineReplay(
  accountQuarantineService: Worker['accountQuarantineService'],
  securityActionService: Worker['securityActionService']
) {
  expect(accountQuarantineService.preview).not.toHaveBeenCalled();
  expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
  expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
}

function recoveredQuarantine({
  attention_state,
  containment_status,
  failed_removals,
  retained_roles,
}: {
  attention_state: 'parked' | 'review_required';
  containment_status: 'contained' | 'incomplete';
  failed_removals: readonly { role_id: string }[];
  retained_roles: readonly { role_id: string }[];
}) {
  return {
    attention_state,
    case_kind: 'compromised_account',
    containment_status,
    id: 'ver-1',
    metadata: {
      account_quarantine: {
        failed_removals,
        member_bypasses: [],
        moderation_action_request_id: accountQuarantineExecuteRequest.id,
        result: containment_status,
        retained_roles,
      },
    },
    quarantine_attempt_id: null,
    server_id: 'guild-1',
    user_id: 'user-1',
  };
}

describe('account-quarantine preview fingerprint', () => {
  it('changes when the persisted recovery thread changes', () => {
    const first = buildAccountQuarantinePreviewFingerprint(defaultAccountQuarantinePreview, {
      adminNotificationReady: true,
      recoveryThreadId: 'thread-1',
      recoveryThreadReady: true,
    });
    const second = buildAccountQuarantinePreviewFingerprint(defaultAccountQuarantinePreview, {
      adminNotificationReady: true,
      recoveryThreadId: 'thread-2',
      recoveryThreadReady: true,
    });

    expect(second).not.toBe(first);
  });
});

describe('ModerationActionRequestService', () => {
  it('produces a read-only live account-quarantine preview for the web flow', async () => {
    const { accountQuarantineService, member, repository, service } = buildService([
      accountQuarantinePreviewRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(accountQuarantineService.preview).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ id: 'ver-1' })
    );
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([
      {
        id: accountQuarantinePreviewRequest.id,
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.PREVIEW_ACCOUNT_QUARANTINE,
          admin_notification_ready: true,
          can_contain: true,
          case_role_ready: true,
          planned_roles: [
            { role_id: 'role-1', role_name: 'Member' },
            { role_id: 'role-privileged', role_name: 'Moderator' },
          ],
          privileged_roles: [{ role_id: 'role-privileged', role_name: 'Moderator' }],
          recovery_thread_ready: true,
          verification_event_id: 'ver-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('reports a configured case role as unready while lockdown repair is still planned', async () => {
    const { accountQuarantineService, repository, service } = buildService([
      accountQuarantinePreviewRequest,
    ]);
    accountQuarantineService.preview.mockResolvedValueOnce({
      canContain: false,
      caseRoleId: 'case-role-1',
      enabled: true,
      lockdown: {
        enabled: true,
        errorCount: 0,
        issues: [],
        plannedActions: [{ channelId: 'channel-1', channelName: 'general', scope: 'channel' }],
      },
      memberAudit: {
        bypasses: [],
        retainedAdministratorRoleIds: [],
        retainedPrivilegedRoleIds: [],
        unremovablePrivilegeReasons: [],
      },
      rolePreview: {
        plannedRoleIds: [],
        privilegedRoleIds: [],
        skippedRoles: [],
      },
    } as any);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(repository.completed[0]).toEqual({
      id: accountQuarantinePreviewRequest.id,
      result: expect.objectContaining({ case_role_ready: false }),
    });
  });

  it('rejects account-quarantine preview after the moderator loses authority', async () => {
    const { accountQuarantineService, reporterMember, repository, service } = buildService([
      accountQuarantinePreviewRequest,
    ]);
    reporterMember.permissions.has.mockReturnValue(false);
    reporterMember.permissions.bitfield = 0n;

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(accountQuarantineService.preview).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        error: 'Account quarantine requires current moderation permission.',
        id: accountQuarantinePreviewRequest.id,
      },
    ]);
  });

  it('executes web account quarantine only after the matching live preview', async () => {
    const {
      accountQuarantineService,
      member,
      moderator,
      repository,
      securityActionService,
      service,
    } = buildService([accountQuarantineExecuteRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.repairActiveCase).toHaveBeenCalledWith(member);
    expect(accountQuarantineService.quarantine).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ id: 'ver-1' }),
      moderator,
      'Account owner reported compromise.',
      { moderationActionRequestId: accountQuarantineExecuteRequest.id }
    );
    expect(repository.completed).toEqual([
      {
        id: accountQuarantineExecuteRequest.id,
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.QUARANTINE_COMPROMISED_ACCOUNT,
          parked: true,
          preview_request_id: completedAccountQuarantinePreviewRequest.id,
          verification_event_id: 'ver-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('rejects web account quarantine when the preview is stale', async () => {
    const { accountQuarantineService, repository, service } = buildService([
      accountQuarantineExecuteRequest,
    ]);
    repository.byId.set(completedAccountQuarantinePreviewRequest.id, {
      ...completedAccountQuarantinePreviewRequest,
      completed_at: new Date(Date.now() - 11 * 60 * 1000),
    });

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        error: 'The live account-quarantine containment state changed; run a new preview.',
        id: accountQuarantineExecuteRequest.id,
      },
    ]);
  });

  it('rejects web account quarantine when live containment state changed after preview', async () => {
    const { accountQuarantineService, repository, securityActionService, service } = buildService([
      accountQuarantineExecuteRequest,
    ]);
    accountQuarantineService.preview.mockResolvedValueOnce({
      ...defaultAccountQuarantinePreview,
      caseRoleId: 'replacement-case-role',
    });

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        error: 'The live account-quarantine containment state changed; run a new preview.',
        id: accountQuarantineExecuteRequest.id,
      },
    ]);
  });

  it('rejects web account quarantine when case repair changes the previewed containment state', async () => {
    const { accountQuarantineService, repository, securityActionService, service } = buildService([
      accountQuarantineExecuteRequest,
    ]);
    accountQuarantineService.preview
      .mockResolvedValueOnce(defaultAccountQuarantinePreview)
      .mockResolvedValueOnce({
        ...defaultAccountQuarantinePreview,
        caseRoleId: 'repaired-case-role',
      });

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.repairActiveCase).toHaveBeenCalled();
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        error: 'The live account-quarantine containment state changed; run a new preview.',
        id: accountQuarantineExecuteRequest.id,
      },
    ]);
  });

  it.each([
    {
      title: 'recovers a committed quarantine receipt after a worker interruption',
      saved: {
        attention_state: 'parked',
        containment_status: 'contained',
        failed_removals: [],
        retained_roles: [{ role_id: 'managed-role' }],
      },
      receipt: {
        containment_status: 'contained',
        parked: true,
        recovered_after_worker_interruption: true,
        retained_roles: 1,
      },
    },
    {
      title: 'recovers an explicitly committed incomplete quarantine after a worker interruption',
      saved: {
        attention_state: 'review_required',
        containment_status: 'incomplete',
        failed_removals: [{ role_id: 'role-failed' }],
        retained_roles: [],
      },
      receipt: {
        containment_status: 'incomplete',
        failed_role_removals: 1,
        parked: false,
        recovered_after_worker_interruption: true,
      },
    },
  ] as const)('$title', async ({ saved, receipt }) => {
    const {
      accountQuarantineService,
      repository,
      securityActionService,
      service,
      verificationEventRepository,
    } = buildService([accountQuarantineExecuteRequest]);
    verificationEventRepository.findById.mockResolvedValueOnce(recoveredQuarantine(saved) as any);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectNoQuarantineReplay(accountQuarantineService, securityActionService);
    expect(repository.completed).toEqual([
      {
        id: accountQuarantineExecuteRequest.id,
        result: expect.objectContaining(receipt),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('does not recover a failed quarantine attempt as a committed receipt', async () => {
    const { accountQuarantineService, repository, service, verificationEventRepository } =
      buildService([accountQuarantineExecuteRequest]);
    verificationEventRepository.findById.mockResolvedValueOnce({
      attention_state: 'review_required',
      case_kind: 'compromised_account',
      containment_status: 'incomplete',
      id: 'ver-1',
      metadata: {
        account_quarantine: {
          failure_stage: 'role_removal',
          moderation_action_request_id: accountQuarantineExecuteRequest.id,
          result: 'failed',
        },
      },
      quarantine_attempt_id: null,
      server_id: 'guild-1',
      user_id: 'user-1',
    } as any);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(accountQuarantineService.preview).toHaveBeenCalledTimes(2);
    expect(accountQuarantineService.quarantine).toHaveBeenCalledTimes(1);
    expect(repository.completed).toEqual([
      {
        id: accountQuarantineExecuteRequest.id,
        result: expect.not.objectContaining({ recovered_after_worker_interruption: true }),
      },
    ]);
  });

  it('rejects account-quarantine execution after the moderator loses authority', async () => {
    const { accountQuarantineService, reporterMember, repository, service } = buildService([
      accountQuarantineExecuteRequest,
    ]);
    reporterMember.permissions.has.mockReturnValue(false);
    reporterMember.permissions.bitfield = 0n;

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        error: 'Account quarantine requires current moderation permission.',
        id: accountQuarantineExecuteRequest.id,
      },
    ]);
  });
});
