import { userActionContext } from './userActionContext';

export function turnstileCompletionFixture() {
  const context = userActionContext({
    userId: 'user-1',
    source: 'captcha',
    guildId: 'guild-1',
    requestId: 'attempt',
  });
  const row = {
    id: '00000000-0000-4000-8000-000000000002',
    verification_event_id: '00000000-0000-4000-8000-000000000003',
    server_id: 'guild-1',
    user_id: 'user-1',
    status: 'pending',
    generation: 1,
    case_revision_at_issue: 2,
    expires_at: new Date(Date.now() + 60_000),
    submission_count: 0,
    case_status: 'pending',
    case_kind: 'standard',
    provider: 'turnstile',
    method_revision: 0,
    server_settings: { captcha_mode: 'manual' },
  };
  return { context, row };
}
