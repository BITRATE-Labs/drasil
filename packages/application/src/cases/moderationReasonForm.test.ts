import { moderationReasonFormCopy } from './moderationReasonForm';

it.each(['native', 'case', 'observed'] as const)(
  'explains rejoining and the effect on open cases for a %s kick',
  (source) => {
    const copy = moderationReasonFormCopy({ action: 'kick', source, reasonRequired: false });
    expect(copy.effect).toContain('can rejoin with an invite');
    expect(copy.effect).toContain('close all their open cases on this server');
  }
);

it.each(['report', 'observed'] as const)(
  'describes a queued %s ban without promising immediate enforcement',
  (source) => {
    const copy = moderationReasonFormCopy({ action: 'ban', source, reasonRequired: true });
    expect(copy.effect).toContain('will queue the ban');
    expect(copy.effect).toContain('Once it takes effect');
    expect(copy.effect).not.toContain('open cases');
    expect(copy.label).toBe('Reason (required)');
    const departed = moderationReasonFormCopy({
      action: 'ban',
      source,
      reasonRequired: true,
      departed: true,
    });
    expect(departed.effect).toContain('queue a ban by ID');
    expect(departed.effect).not.toContain('open cases');
  }
);

it.each(['case', 'native'] as const)('states the consequences of a %s ban once', (source) => {
  const copy = moderationReasonFormCopy({ source, action: 'ban', reasonRequired: false });
  expect(copy.effect).toBe(
    'They can’t rejoin until the ban is lifted. Drasil will close all their open cases on this server.'
  );
  expect(copy.label).toBe('Reason (optional)');
  expect(copy.title).toBe('Ban member');
});

it('distinguishes a departed case subject from a member who can be kicked', () => {
  const options = { source: 'case', reasonRequired: false, departed: true } as const;
  const ban = moderationReasonFormCopy({ ...options, action: 'ban' });
  const kick = moderationReasonFormCopy({ ...options, action: 'kick' });
  expect(ban.effect).toMatch(/already left.*ban this account by ID.*close all their open cases/i);
  expect(ban.title).toBe('Ban by ID');
  expect(kick.effect).not.toContain('removed');
  expect(kick.effect).toMatch(/only current members/i);
});
