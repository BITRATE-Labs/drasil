import { Events } from 'discord.js';
import {
  buildManualIntakeMember,
  buildWritableConfigService,
  buildHandler,
  memberUpdateListener,
  memberBeforeRoleGrant,
  honeypotSecurityActions,
  guildWithHoneypotRole,
} from './eventHandlerTestHarness';

function successfulCaseOpen() {
  return jest.fn().mockResolvedValue({
    opened: true,
    caseRoleAttempted: true,
    caseRoleActive: true,
  });
}

function manualIntakeContext(openAdminCase = successfulCaseOpen()) {
  const client = { on: jest.fn(), user: { id: 'bot-1', bot: true } };
  const role = { id: 'manual-role', name: 'Pending Investigation' };
  return { client, role, openAdminCase };
}

function manualIntakeGuild(
  role: ReturnType<typeof manualIntakeContext>['role'],
  fetchAuditLogs: jest.Mock
) {
  return {
    id: 'guild-1',
    roles: { cache: new Map([[role.id, role]]), fetch: jest.fn() },
    members: { fetch: jest.fn() },
    fetchAuditLogs,
  };
}

function roleAssignmentLog(
  role: ReturnType<typeof manualIntakeContext>['role'],
  moderator: { id: string; bot: boolean },
  assignedAt: number
) {
  return jest.fn().mockResolvedValue({
    entries: [
      {
        id: 'audit-1',
        target: { id: 'user-1' },
        executor: moderator,
        createdTimestamp: assignedAt,
        changes: [{ key: '$add', new: [{ id: role.id, name: role.name }] }],
      },
    ],
  });
}

function manualIntakeHandler(
  client: ReturnType<typeof manualIntakeContext>['client'],
  role: { id: string },
  openAdminCase: jest.Mock,
  gracePeriodSeconds: number
) {
  const configService = buildWritableConfigService({
    case_role_id: 'case-role',
    settings: {
      manual_intake_enabled: true,
      manual_intake_role_id: role.id,
      manual_intake_grace_period_seconds: gracePeriodSeconds,
    },
  });
  const handler = buildHandler({
    client,
    configService,
    securityActionService: {
      handleSuspiciousMessage: jest.fn(),
      handleSuspiciousJoin: jest.fn(),
      openCaseForSuspiciousMessage: jest.fn(),
      openCaseForSuspiciousJoin: jest.fn(),
      openAdminCase,
      recordRejoinAfterKickDetection: jest.fn(),
    },
  });
  return handler;
}

async function processAssignedRole(
  client: ReturnType<typeof manualIntakeContext>['client'],
  role: ReturnType<typeof manualIntakeContext>['role'],
  guild: ReturnType<typeof manualIntakeGuild>,
  openAdminCase: jest.Mock,
  graceSeconds: number
) {
  const currentMember = buildManualIntakeMember(guild, [role.id]);
  (guild.members.fetch as jest.Mock).mockResolvedValue(currentMember);
  const handler = manualIntakeHandler(client, role, openAdminCase, graceSeconds);
  await handler.setupEventHandlers();
  const updateHandler = memberUpdateListener(client);
  await updateHandler?.(
    buildManualIntakeMember(guild, []),
    buildManualIntakeMember(guild, [role.id])
  );
  await jest.runOnlyPendingTimersAsync();
  return currentMember;
}

describe('EventHandler (unit)', () => {
  it('opens a manual intake case when the configured trigger role remains after the grace period', async () => {
    jest.useFakeTimers();
    try {
      const { openAdminCase, client, role } = manualIntakeContext();
      const moderator = { id: 'mod-1', bot: false };
      const guild = manualIntakeGuild(role, roleAssignmentLog(role, moderator, Date.now()));
      const currentMember = await processAssignedRole(client, role, guild, openAdminCase, 0);

      expect(openAdminCase).toHaveBeenCalledWith(
        currentMember,
        moderator,
        expect.objectContaining({
          action: 'open_case',
          metadata: expect.objectContaining({
            type: 'manual_role_intake',
            bulk_intake: false,
            trigger: 'manual_role_assignment',
            sourceRoleId: role.id,
            sourceRoleName: role.name,
            assignedById: moderator.id,
          }),
        })
      );
      expect(currentMember.roles.remove).toHaveBeenCalledWith(
        role.id,
        'Manual intake trigger role consumed by Drasil'
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('attributes delayed manual intake using the configured grace-period audit window', async () => {
    jest.useFakeTimers();
    try {
      const { openAdminCase, client, role } = manualIntakeContext();
      const moderator = { id: 'mod-1', bot: false };
      const assignedAt = Date.now();
      const guild = manualIntakeGuild(role, roleAssignmentLog(role, moderator, assignedAt));
      const currentMember = await processAssignedRole(client, role, guild, openAdminCase, 120);

      expect(openAdminCase).toHaveBeenCalledWith(
        currentMember,
        moderator,
        expect.objectContaining({
          metadata: expect.objectContaining({ assignedById: moderator.id }),
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not attribute manual intake to audit entries without role-change details', async () => {
    jest.useFakeTimers();
    try {
      const { openAdminCase, client, role } = manualIntakeContext();
      const guild = manualIntakeGuild(
        role,
        jest.fn().mockResolvedValue({
          entries: [
            {
              id: 'audit-1',
              target: { id: 'user-1' },
              executor: { id: 'mod-1', bot: false },
              createdTimestamp: Date.now(),
            },
          ],
        })
      );
      const currentMember = await processAssignedRole(client, role, guild, openAdminCase, 0);

      expect(openAdminCase).toHaveBeenCalledWith(
        currentMember,
        client.user,
        expect.objectContaining({
          metadata: expect.objectContaining({ assignedById: null }),
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels manual intake when the trigger role is removed during the grace period', async () => {
    jest.useFakeTimers();
    try {
      const { openAdminCase, client, role } = manualIntakeContext(jest.fn());
      const guild = manualIntakeGuild(role, jest.fn());
      const handler = manualIntakeHandler(client, role, openAdminCase, 30);
      await handler.setupEventHandlers();
      const updateHandler = memberUpdateListener(client);

      await updateHandler?.(
        buildManualIntakeMember(guild, []),
        buildManualIntakeMember(guild, [role.id])
      );
      await updateHandler?.(
        buildManualIntakeMember(guild, [role.id]),
        buildManualIntakeMember(guild, [])
      );
      await jest.advanceTimersByTimeAsync(30_000);

      expect(openAdminCase).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels pending manual intake when the member leaves so a later role assignment can reschedule', async () => {
    jest.useFakeTimers();
    try {
      const { openAdminCase, client, role } = manualIntakeContext();
      const guild = manualIntakeGuild(role, jest.fn().mockResolvedValue({ entries: [] }));
      const currentMember = buildManualIntakeMember(guild, [role.id]);
      (guild.members.fetch as jest.Mock).mockResolvedValue(currentMember);
      const handler = manualIntakeHandler(client, role, openAdminCase, 30);
      await handler.setupEventHandlers();
      const updateHandler = memberUpdateListener(client);
      const removeHandler = client.on.mock.calls.find(
        ([event]) => event === Events.GuildMemberRemove
      )?.[1];

      await updateHandler?.(
        buildManualIntakeMember(guild, []),
        buildManualIntakeMember(guild, [role.id])
      );
      await removeHandler?.(buildManualIntakeMember(guild, [role.id]));
      await jest.advanceTimersByTimeAsync(30_000);

      expect(openAdminCase).not.toHaveBeenCalled();

      await updateHandler?.(
        buildManualIntakeMember(guild, []),
        buildManualIntakeMember(guild, [role.id])
      );
      await jest.advanceTimersByTimeAsync(30_000);

      expect(openAdminCase).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('routes newly assigned honeypot roles through role gate response mode', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const honeypotRole = { id: '111111111111111111', name: 'Robot' };
    const oldMember = memberBeforeRoleGrant();
    const newMember = {
      ...oldMember,
      roles: { cache: new Map([[honeypotRole.id, honeypotRole]]) },
      guild: guildWithHoneypotRole(honeypotRole),
    };
    const configService = buildWritableConfigService({
      guild_id: 'guild-1',
      settings: {
        role_gate_enabled: true,
        honeypot_role_id: honeypotRole.id,
        honeypot_role_response_mode: 'restrict',
      },
    });
    const securityActionService = honeypotSecurityActions();
    const handler = buildHandler({ client, configService, securityActionService });
    await handler.setupEventHandlers();
    const updateHandler = memberUpdateListener(client);

    await updateHandler?.(oldMember as any, newMember as any);

    expect(securityActionService.handleHoneypotRoleAssignment).toHaveBeenCalledWith(newMember, {
      roleId: honeypotRole.id,
      roleName: honeypotRole.name,
      responseMode: 'restrict',
    });
  });
});
