import {
  createCaptchaActions,
  captchaCommandSchema,
  captchaOutcomeSchema,
  type CaptchaActions,
  type CaptchaCommand,
  type CaptchaOutcome,
  type CaptchaDependencies,
} from './captcha';
import type { ActionContext } from '../context';

const user: ActionContext = {
  guildId: 'guild',
  requestId: 'request',
  source: 'web',
  actor: { kind: 'user', userId: 'moderator' },
};
const target = { caseId: 'case', targetUserId: 'target' };

function passCommand({ generation = 2, expectedCaseRevision = 0 } = {}): CaptchaCommand {
  return {
    kind: 'apply_captcha_pass',
    ...target,
    challengeId: 'challenge',
    generation,
    expectedCaseRevision,
  };
}
function bypassCommand(): CaptchaCommand {
  return {
    kind: 'bypass_captcha_challenge',
    ...target,
    expectedChallengeId: 'challenge',
    expectedGeneration: 2,
    reason: 'Reviewed',
  };
}

function setup(): {
  deps: CaptchaDependencies;
  actions: CaptchaActions;
  applied(): number;
  revoke(): void;
} {
  let applied = 0;
  let permission = (1n << 40n).toString();
  const deps: CaptchaDependencies = {
    authority: {
      async loadFresh() {
        return {
          guildId: 'guild',
          userId: 'moderator',
          present: true,
          owner: false,
          permissions: permission,
          roleIds: [],
        };
      },
    },
    confirmations: {
      async verify() {
        return true;
      },
    },
    state: {
      async load() {
        return {
          guildId: 'guild',
          caseId: 'case',
          targetUserId: 'target',
          status: 'pending',
          caseKind: 'standard',
          challenge: { id: 'challenge', generation: 2, caseRevision: 0, status: 'passed' },
        };
      },
    },
    settings: {
      async loadFresh() {
        return { enabled: true };
      },
    },
    workflows: {
      async recoverCommitted() {
        return null;
      },
      async request() {
        return {
          action_type: 'request_captcha_challenge',
          challenge_id: 'challenge',
          generation: 2,
          delivered: true,
          target_user_id: 'target',
          verification_event_id: 'case',
        };
      },
      async bypass() {
        return {
          action_type: 'bypass_captcha_challenge',
          challenge_id: 'challenge',
          generation: 2,
          bypassed: true,
          target_user_id: 'target',
          verification_event_id: 'case',
        };
      },
      async applyPass() {
        applied++;
        return {
          action_type: 'apply_captcha_pass',
          challenge_id: 'challenge',
          generation: 2,
          effect: 'resolved',
          resolved: true,
          held_reason: null,
          target_user_id: 'target',
          verification_event_id: 'case',
        };
      },
      async notifyAttention() {
        return {
          action_type: 'notify_captcha_attention',
          challenge_id: 'challenge',
          generation: 2,
          reason: 'expired',
          notified: true,
          target_user_id: 'target',
          verification_event_id: 'case',
        };
      },
    },
  };
  return {
    deps,
    actions: createCaptchaActions(deps),
    applied: (): number => applied,
    revoke: (): void => {
      permission = '0';
    },
  };
}

test('a held pass preserves completion of the original case without asserting current access', () => {
  const receipt = {
    action_type: 'apply_captcha_pass',
    challenge_id: 'challenge',
    generation: 2,
    target_user_id: target.targetUserId,
    verification_event_id: target.caseId,
    effect: 'held',
    held_reason: 'other_pending_case',
    resolved: false,
    case_finalized: true,
  };
  expect(captchaOutcomeSchema.parse(receipt)).toEqual(receipt);
});

test.each([
  {
    title: 'stale_generation_cannot_apply_pass',
    purpose: 'captcha_pass',
    command: passCommand({ generation: 1 }),
    code: 'stale_state',
  },
  {
    title: 'a revision mismatch cannot apply a pass',
    purpose: 'captcha_pass',
    command: passCommand({ expectedCaseRevision: 1 }),
    code: 'stale_state',
  },
  {
    title: 'the two internal purposes cannot authorize one another',
    purpose: 'captcha_attention',
    command: passCommand(),
    code: 'permission_denied',
  },
] as const)('$title', async ({ purpose, command, code }) => {
  const { actions, applied } = setup();
  const result = await actions.execute({ ...user, actor: { kind: 'system', purpose } }, command);
  expect(result).toEqual({ kind: 'denied', code });
  expect(applied()).toBe(0);
});

test('external_input_cannot_select_captcha_system_actor', () => {
  expect(
    captchaCommandSchema.safeParse({
      ...passCommand(),
      actor: { kind: 'system', purpose: 'captcha_pass' },
    }).success
  ).toBe(false);
});

test('moderator_bypass_rechecks_authority', async () => {
  const { actions, revoke } = setup();
  revoke();
  expect(await actions.execute(user, bypassCommand())).toEqual({
    kind: 'denied',
    code: 'permission_denied',
  });
});

test('a source string does not authorize internal effects', async () => {
  const { actions, applied } = setup();
  expect(await actions.execute({ ...user, source: 'captcha' }, passCommand())).toEqual({
    kind: 'denied',
    code: 'permission_denied',
  });
  expect(applied()).toBe(0);
});

test('a verified current pass applies exactly once through the pass workflow', async () => {
  const { actions, applied } = setup();
  expect(
    await actions.execute(
      { ...user, actor: { kind: 'system', purpose: 'captcha_pass' } },
      passCommand()
    )
  ).toMatchObject({ kind: 'outcome', outcome: { resolved: true } });
  expect(applied()).toBe(1);
});

test('a fresh disabled policy blocks a new request', async () => {
  const { actions, deps } = setup();
  deps.settings.loadFresh = async (): Promise<{ enabled: boolean }> => ({ enabled: false });
  expect(await actions.execute(user, { kind: 'request_captcha_challenge', ...target })).toEqual({
    kind: 'denied',
    code: 'policy_disabled',
  });
});
test('an authenticated bypass delegates final eligibility to the transactional workflow', async () => {
  const { actions, deps } = setup();
  deps.settings.loadFresh = async (): Promise<{ enabled: boolean }> => ({ enabled: false });
  deps.workflows.bypass = jest.fn(async () => {
    throw new Error('Challenge is not eligible');
  });
  await expect(actions.execute(user, bypassCommand())).rejects.toThrow('Challenge is not eligible');
  expect(deps.workflows.bypass).toHaveBeenCalledTimes(1);
});
test('an unconfirmed moderator command cannot mutate a challenge', async () => {
  const { actions, deps } = setup();
  deps.confirmations.verify = async (): Promise<boolean> => false;
  expect(await actions.execute(user, { kind: 'request_captcha_challenge', ...target })).toEqual({
    kind: 'denied',
    code: 'confirmation_required',
  });
});
test('retry refuses a different displayed generation', async () => {
  const { actions } = setup();
  expect(
    await actions.execute(user, {
      kind: 'retry_captcha_challenge',
      ...target,
      expectedChallengeId: 'challenge',
      expectedGeneration: 1,
    })
  ).toEqual({ kind: 'denied', code: 'stale_state' });
});

test('a recorded mutation can finish its receipt after authority changes', async () => {
  const { actions, deps, revoke } = setup();
  revoke();
  deps.workflows.recoverCommitted = async (): Promise<CaptchaOutcome> => ({
    action_type: 'bypass_captcha_challenge',
    challenge_id: 'challenge',
    generation: 2,
    bypassed: true,
    resumed: true,
    target_user_id: 'target',
    verification_event_id: 'case',
  });
  expect(await actions.execute(user, bypassCommand())).toMatchObject({
    kind: 'outcome',
    outcome: { resumed: true },
  });
});

it('accepts a generation-bound member assistance attention command', () => {
  expect(
    captchaCommandSchema.safeParse({
      kind: 'notify_captcha_attention',
      ...target,
      challengeId: 'challenge',
      generation: 2,
      reason: 'member_assistance',
    }).success
  ).toBe(true);
});
