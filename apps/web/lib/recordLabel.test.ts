import { STALE_CASE_ACTOR_ID, CAPTCHA_ACTOR_ID, systemActorLabel } from '@drasil/application';
import { describe, expect, it } from 'vitest';
import { actorLabel } from './recordLabel';

describe('actorLabel', () => {
  it.each([CAPTCHA_ACTOR_ID, STALE_CASE_ACTOR_ID])('matches the shared label for %s', (id) => {
    expect(actorLabel(id)).toBe(systemActorLabel(id));
  });

  it('passes member ids through unchanged', () => {
    expect(actorLabel('910000000000000003')).toBe('910000000000000003');
  });
});
