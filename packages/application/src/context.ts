export type SystemPurpose =
  'captcha_pass' | 'captcha_attention' | 'report_ban_recovery' | 'stale_case_dismissal';

export interface ActionContext {
  readonly guildId: string;
  readonly requestId: string;
  readonly source: string;
  readonly actor:
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'system'; readonly purpose: SystemPurpose };
}

export const CAPTCHA_ACTOR_ID = 'drasil:captcha';
export const STALE_CASE_ACTOR_ID = 'drasil:stale-case';
export const STALE_CASE_ACTOR_LABEL = 'Drasil inactivity policy';

const SYSTEM_ACTOR_LABELS: Readonly<Record<string, string>> = {
  [CAPTCHA_ACTOR_ID]: 'Drasil security check',
  [STALE_CASE_ACTOR_ID]: STALE_CASE_ACTOR_LABEL,
};

/** Persisted automated actor ids render as product labels, never as user mentions. */
export function systemActorLabel(actorId: string): string | null {
  return SYSTEM_ACTOR_LABELS[actorId] ?? null;
}
