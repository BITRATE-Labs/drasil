import { moderationReasonFormCopy } from './moderationReasonForm';

it('discloses the pending case resolution on observed kicks', () => {
  const copy = moderationReasonFormCopy({
    action: 'kick',
    source: 'observed',
    reasonRequired: false,
  });
  expect(copy.effect).toContain('resolves pending cases as kicked');
});

it.each(['report', 'observed'] as const)(
  'describes a queued %s ban without promising immediate enforcement',
  (source) => {
    const copy = moderationReasonFormCopy({ action: 'ban', source, reasonRequired: true });
    expect(copy.effect).toMatch(/submit queues a ban/i);
    expect(copy.prompt).toMatch(/required/i);
    expect(copy.label).not.toMatch(/optional/i);
  }
);

it.each([
  ['ban', 'banned'],
  ['kick', 'kicked'],
] as const)('explains what a native %s does to pending cases', (action, status) => {
  const copy = moderationReasonFormCopy({ action, source: 'native', reasonRequired: false });
  expect(copy.effect).toContain(`resolves pending cases as ${status}`);
});

it('distinguishes a departed case subject from a member who can be kicked', () => {
  const options = { source: 'case', reasonRequired: false, departed: true } as const;
  const ban = moderationReasonFormCopy({ ...options, action: 'ban' });
  const kick = moderationReasonFormCopy({ ...options, action: 'kick' });
  expect(ban.effect).toMatch(/submit bans.*by ID.*resolves pending cases/i);
  expect(ban.prompt).toMatch(/leave it blank/i);
  expect(kick.effect).not.toMatch(/submit kicks/i);
  expect(kick.effect).toMatch(/only current members/i);
});
