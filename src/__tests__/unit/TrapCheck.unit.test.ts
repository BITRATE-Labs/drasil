import { trapFixture, trapMember } from '../fakes/trapMember';
import { checkTrapMember } from '../../services/captcha/trapMember';
import type { IRoleManager } from '../../services/RoleManager';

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
