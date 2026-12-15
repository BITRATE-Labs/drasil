import { trapFixture, trapMember } from '../fakes/trapMember';
import { checkTrapMember } from '../../services/captcha/trapMember';
import { RoleManager, type IRoleManager } from '../../services/RoleManager';
import { PermissionFlagsBits as P } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { trapReleaseMarker } from '../../repositories/trapCheck';
import { compensateTrapRelease } from '../../services/captcha/trapRelease';

describe('Fresh trap-role execution prerequisites', () => {
  const trap = trapFixture();
  function context() {
    const actor = trapMember(trap);
    const roles = {
      assertSafeCaseRole: jest.fn().mockResolvedValue(undefined),
    } as unknown as IRoleManager;
    return {
      ...actor,
      rolesManager: roles,
      read: () => checkTrapMember(actor.member, trap, roles, 'issue'),
    };
  }
  it('confirms the actual case and trap roles, membership and user-visible thread', async () => {
    const { member, read, fetchMember, thread } = context();
    expect(await read()).toBe(member);
    expect(fetchMember).toHaveBeenCalledWith({ user: member.id, force: true });
    expect(thread.members.fetch).toHaveBeenCalledWith({ member: member.id, force: true });
  });
  it.each([
    'role',
    'trap',
    'permission',
    'membership',
    'hierarchy',
    'channel',
    'thread user',
    'bot',
    'lost safety',
  ])('holds for stale %s', async (reason) => {
    const { member, read, permission, held, bot, thread, rolesManager } = context();
    if (reason === 'role') held.delete(trap.caseRoleId);
    if (reason === 'trap') held.delete(trap.roleId);
    if (reason === 'permission') permission.mockReturnValue(false);
    if (reason === 'membership') Object.assign(member, { joinedAt: new Date() });
    if (reason === 'hierarchy') bot.roles.highest.comparePositionTo.mockReturnValue(0);
    if (reason === 'channel') thread.parentId = trap.adminChannelId;
    if (reason === 'thread user')
      thread.members.fetch.mockRejectedValue(new Error('private thread'));
    if (reason === 'bot') Object.assign(member.user, { bot: true });
    if (reason === 'lost safety')
      jest.mocked(rolesManager.assertSafeCaseRole).mockRejectedValue(new Error('changed'));
    expect(await read()).toBeNull();
  });
  let manager: RoleManager;
  beforeEach(() => {
    manager = new RoleManager({
      getServerConfig: jest.fn().mockResolvedValue({
        verification_channel_id: trap.verificationChannelId,
        case_role_id: trap.caseRoleId,
      }),
    } as unknown as IConfigService);
  });
  it.each(['issue', 'pass', 'cleaned'] as const)(
    'checks fresh case-role overwrites during %s',
    async (phase) => {
      const { member, caseAllows, held } = trapMember(trap);
      if (phase === 'cleaned') held.delete(trap.roleId);
      caseAllows.set(
        trap.verificationChannelId,
        P.ViewChannel | P.ReadMessageHistory | P.SendMessagesInThreads
      );
      expect(await checkTrapMember(member, trap, manager, phase)).toBe(member);
      caseAllows.set(trap.adminChannelId, P.ViewChannel);
      expect(await checkTrapMember(member, trap, manager, phase)).toBeNull();
      caseAllows.set(trap.adminChannelId, 0n);
      caseAllows.set(trap.verificationChannelId, P.AttachFiles);
      expect(await checkTrapMember(member, trap, manager, phase)).toBeNull();
    }
  );
  it('refuses an unsafe compensation after a previously safe role gains channel access', async () => {
    const { member, caseAllows, held } = trapMember(trap);
    expect(await checkTrapMember(member, trap, manager, 'pass')).toBe(member);
    held.delete(trap.caseRoleId);
    held.delete(trap.roleId);
    caseAllows.set(trap.adminChannelId, P.SendMessages);
    const pending = {
      id: trap.verificationEventId,
      server_id: trap.serverId,
      user_id: trap.userId,
      detection_event_id: trap.detectionId,
      case_revision: 1,
      status: 'pending',
      case_kind: 'standard',
      containment_status: 'not_applicable',
      quarantine_attempt_id: null,
      metadata: {
        trap_case_role_id: trap.caseRoleId,
        user_snapshot: { id: trap.userId, joined_at: trap.joinedAt },
      },
    };
    const events = {
      findByUserAndServer: jest.fn().mockResolvedValue([pending]),
      patchMetadata: jest.fn().mockResolvedValue(pending),
    } as unknown as IVerificationEventRepository;
    const safe = jest.spyOn(manager, 'assertSafeCaseRole');
    expect(
      await compensateTrapRelease(
        member,
        trap,
        events,
        manager,
        trapReleaseMarker(trap, 'check', 1, 'original')
      )
    ).toBe('trap_compensation_failed');
    expect(safe).toHaveBeenCalledWith(member, trap.caseRoleId, {
      verificationChannelId: trap.verificationChannelId,
    });
    safe.mockRestore();
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(held.has(trap.caseRoleId)).toBe(false);
  });
  it('never authorizes adding a separate access role or regranting a quarantined trap', async () => {
    const binding = { ...trap, memberAccessRoleId: '910000000000000088', snapshotId: 'snapshot' };
    const { member, held } = trapMember(binding);
    const { rolesManager } = context();
    expect(await checkTrapMember(member, binding, rolesManager, 'pass')).toBe(member);
    held.delete(binding.memberAccessRoleId);
    expect(await checkTrapMember(member, binding, rolesManager, 'pass')).toBeNull();
    expect(member.roles.add).not.toHaveBeenCalled();
  });
});
