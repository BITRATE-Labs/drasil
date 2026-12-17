import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildWritableConfigService,
  buildHandler,
  memberUpdateListener,
  memberBeforeRoleGrant,
  honeypotSecurityActions,
  guildWithHoneypotRole,
} from './eventHandlerTestHarness';

function memberHoldingCaseRole(caseRole: { id: string }) {
  return {
    id: 'user-1',
    user: { tag: 'test-user#0001' },
    guild: { id: 'guild-1' },
    roles: { cache: new Map([[caseRole.id, caseRole]]) },
  };
}

async function dispatchRoleUpdate(
  handler: ReturnType<typeof buildHandler>,
  client: Parameters<typeof memberUpdateListener>[0],
  oldMember: unknown,
  newMember: unknown
) {
  await handler.setupEventHandlers();
  const updateHandler = memberUpdateListener(client);
  await updateHandler?.(oldMember as any, newMember as any);
}

describe('EventHandler (unit)', () => {
  it('enforces active-case role quarantine before role-gate handling', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const caseRole = { id: 'case-role', name: 'Case' };
    const honeypotRole = { id: '111111111111111111', name: 'Robot' };
    const activeCase = {
      id: 'verification-1',
      server_id: 'guild-1',
      user_id: 'user-1',
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      metadata: {},
    };
    const oldMember = {
      id: 'user-1',
      partial: false,
      user: { id: 'user-1', bot: false, username: 'test-user', tag: 'test-user#0001' },
      roles: { cache: new Map([[caseRole.id, caseRole]]) },
      guild: { id: 'guild-1' },
    };
    const newMember = {
      ...oldMember,
      roles: {
        cache: new Map([
          [caseRole.id, caseRole],
          [honeypotRole.id, honeypotRole],
        ]),
      },
      guild: guildWithHoneypotRole(honeypotRole),
    };
    const configService = buildWritableConfigService({
      guild_id: 'guild-1',
      case_role_id: caseRole.id,
      settings: {
        role_gate_enabled: true,
        honeypot_role_id: honeypotRole.id,
        honeypot_role_response_mode: 'restrict',
      },
    });
    const securityActionService = honeypotSecurityActions();
    const roleQuarantineService = {
      enforceActiveCaseRoleUpdate: jest.fn().mockResolvedValue({
        addedRoleIds: [honeypotRole.id],
        removedRoleIds: [honeypotRole.id],
        skippedRoles: [{ role_id: 'managed-role', reason: 'managed' }],
        failedRemovals: [],
      }),
    };
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
      findByUserAndServer: jest.fn().mockResolvedValue([activeCase]),
      findById: jest.fn().mockResolvedValue({
        ...activeCase,
        containment_status: CaseContainmentStatus.INCOMPLETE,
      }),
    };
    const notificationManager = {
      updateNotificationButtons: jest.fn().mockResolvedValue(undefined),
    };
    const moderationQueueService = { upsertCaseMirror: jest.fn().mockResolvedValue(undefined) };
    const handler = buildHandler({
      client,
      configService,
      securityActionService,
      roleQuarantineService,
      verificationEventRepository,
      notificationManager,
      moderationQueueService,
    });
    await dispatchRoleUpdate(handler, client, oldMember, newMember);

    expect(verificationEventRepository.findActiveByUserAndServer).toHaveBeenCalledWith(
      'user-1',
      'guild-1'
    );
    expect(roleQuarantineService.enforceActiveCaseRoleUpdate).toHaveBeenCalledWith(
      oldMember,
      newMember,
      activeCase
    );
    expect(
      roleQuarantineService.enforceActiveCaseRoleUpdate.mock.invocationCallOrder[0]
    ).toBeLessThan(securityActionService.handleHoneypotRoleAssignment.mock.invocationCallOrder[0]);
    expect(notificationManager.updateNotificationButtons).toHaveBeenCalledWith(
      expect.objectContaining({ containment_status: CaseContainmentStatus.INCOMPLETE }),
      VerificationStatus.PENDING
    );
    expect(moderationQueueService.upsertCaseMirror).toHaveBeenCalled();
  });

  it('does not enforce active-case role quarantine after restrictions are lifted', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const gainedRole = { id: '111111111111111111', name: 'Member' };
    const oldMember = memberBeforeRoleGrant();
    const newMember = {
      ...oldMember,
      roles: { cache: new Map([[gainedRole.id, gainedRole]]) },
    };
    const configService = buildWritableConfigService({
      guild_id: 'guild-1',
      case_role_id: 'case-role',
      settings: {},
    });
    const roleQuarantineService = {
      enforceActiveCaseRoleUpdate: jest.fn(),
    };
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn(),
      findByUserAndServer: jest.fn().mockResolvedValue([]),
      findPendingByServer: jest.fn().mockResolvedValue([]),
    };
    const handler = buildHandler({
      client,
      configService,
      roleQuarantineService,
      verificationEventRepository,
    });
    await dispatchRoleUpdate(handler, client, oldMember, newMember);

    expect(verificationEventRepository.findActiveByUserAndServer).toHaveBeenCalledWith(
      'user-1',
      'guild-1'
    );
    expect(roleQuarantineService.enforceActiveCaseRoleUpdate).not.toHaveBeenCalled();
  });

  it('handles removal of the required case role from a parked compromised account', async () => {
    const caseRole = { id: 'case-role' };
    const oldMember = memberHoldingCaseRole(caseRole);
    const newMember = {
      ...oldMember,
      roles: { cache: new Map() },
    };
    const activeCase = {
      id: 'verification-1',
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      quarantine_case_role_id: caseRole.id,
    };
    const roleQuarantineService = {
      enforceActiveCaseRoleUpdate: jest.fn().mockResolvedValue({
        addedRoleIds: [],
        removedRoleIds: [],
        skippedRoles: [],
        failedRemovals: [],
        containmentRegressed: false,
      }),
    };
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
    };
    const handler = buildHandler({ roleQuarantineService, verificationEventRepository });

    await (handler as any).enforceActiveCaseRoleQuarantine(oldMember, newMember, {
      case_role_id: 'replacement-case-role',
    });

    expect(roleQuarantineService.enforceActiveCaseRoleUpdate).toHaveBeenCalledWith(
      oldMember,
      newMember,
      activeCase
    );
  });

  it.each([
    {
      name: 'enforces gained roles for an incomplete compromised case without its case role',
      caseId: 'verification-incomplete',
      persistedCaseRoleId: 'persisted-case-role',
      configuredCaseRoleId: 'current-case-role',
    },
    {
      name: 'enforces gained roles when an incomplete compromised case has no case-role identity',
      caseId: 'verification-no-case-role',
      persistedCaseRoleId: null,
      configuredCaseRoleId: null,
    },
  ])('$name', async ({ caseId, persistedCaseRoleId, configuredCaseRoleId }) => {
    const gainedRole = { id: 'privileged-role' };
    const oldMember = {
      id: 'user-1',
      user: { tag: 'test-user#0001' },
      guild: { id: 'guild-1' },
      roles: { cache: new Map() },
    };
    const newMember = {
      ...oldMember,
      roles: { cache: new Map([[gainedRole.id, gainedRole]]) },
    };
    const activeCase = {
      id: caseId,
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
      quarantine_case_role_id: persistedCaseRoleId,
    };
    const roleQuarantineService = {
      enforceActiveCaseRoleUpdate: jest.fn().mockResolvedValue({
        addedRoleIds: [gainedRole.id],
        removedRoleIds: [gainedRole.id],
        skippedRoles: [],
        failedRemovals: [],
      }),
    };
    const handler = buildHandler({
      roleQuarantineService,
      verificationEventRepository: {
        findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
      },
    });

    await (handler as any).enforceActiveCaseRoleQuarantine(oldMember, newMember, {
      case_role_id: configuredCaseRoleId,
    });

    expect(roleQuarantineService.enforceActiveCaseRoleUpdate).toHaveBeenCalledWith(
      oldMember,
      newMember,
      activeCase
    );
  });

  it('enforces an older parked quarantine when the newest pending case is standard', async () => {
    const persistedCaseRole = { id: 'persisted-case-role' };
    const oldMember = {
      id: 'user-1',
      user: { tag: 'test-user#0001' },
      guild: { id: 'guild-1' },
      roles: { cache: new Map([[persistedCaseRole.id, persistedCaseRole]]) },
    };
    const newMember = { ...oldMember, roles: { cache: new Map() } };
    const newestStandardCase = {
      id: 'verification-standard',
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.STANDARD,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
    };
    const parkedCase = {
      id: 'verification-parked',
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      quarantine_case_role_id: persistedCaseRole.id,
    };
    const roleQuarantineService = {
      enforceActiveCaseRoleUpdate: jest.fn().mockResolvedValue({
        addedRoleIds: [],
        removedRoleIds: [],
        skippedRoles: [],
        failedRemovals: [],
      }),
    };
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(newestStandardCase),
      findByUserAndServer: jest.fn().mockResolvedValue([newestStandardCase, parkedCase]),
    };
    const handler = buildHandler({ roleQuarantineService, verificationEventRepository });

    await (handler as any).enforceActiveCaseRoleQuarantine(oldMember, newMember, {
      case_role_id: 'current-case-role',
    });

    expect(roleQuarantineService.enforceActiveCaseRoleUpdate).toHaveBeenCalledWith(
      oldMember,
      newMember,
      parkedCase
    );
  });

  it('enforces an older incomplete compromised quarantine when the newest case is standard', async () => {
    const newestStandardCase = {
      id: 'verification-standard',
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.STANDARD,
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
    };
    const incompleteCompromisedCase = {
      id: 'verification-compromised',
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
    };
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(newestStandardCase),
      findByUserAndServer: jest
        .fn()
        .mockResolvedValue([newestStandardCase, incompleteCompromisedCase]),
    };
    const handler = buildHandler({ verificationEventRepository });

    await expect((handler as any).findEnforcedActiveCase('user-1', 'guild-1')).resolves.toBe(
      incompleteCompromisedCase
    );
  });

  it('does not refresh parked surfaces for a harmless retained managed role', async () => {
    const caseRole = { id: 'case-role' };
    const managedRole = { id: 'managed-role' };
    const oldMember = memberHoldingCaseRole(caseRole);
    const newMember = {
      ...oldMember,
      roles: {
        cache: new Map([
          [caseRole.id, caseRole],
          [managedRole.id, managedRole],
        ]),
      },
    };
    const activeCase = {
      id: 'verification-1',
      status: VerificationStatus.PENDING,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
    };
    const roleQuarantineService = {
      enforceActiveCaseRoleUpdate: jest.fn().mockResolvedValue({
        addedRoleIds: [managedRole.id],
        removedRoleIds: [],
        skippedRoles: [{ role_id: managedRole.id, reason: 'managed role' }],
        failedRemovals: [],
      }),
    };
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
      findById: jest.fn().mockResolvedValue(activeCase),
    };
    const notificationManager = {
      updateNotificationButtons: jest.fn().mockResolvedValue(undefined),
    };
    const moderationQueueService = { upsertCaseMirror: jest.fn().mockResolvedValue(undefined) };
    const handler = buildHandler({
      roleQuarantineService,
      verificationEventRepository,
      notificationManager,
      moderationQueueService,
    });

    await (handler as any).enforceActiveCaseRoleQuarantine(oldMember, newMember, {
      case_role_id: caseRole.id,
    });

    expect(notificationManager.updateNotificationButtons).not.toHaveBeenCalled();
    expect(moderationQueueService.upsertCaseMirror).not.toHaveBeenCalled();
  });
});
