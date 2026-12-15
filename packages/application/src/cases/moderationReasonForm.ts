export const MODERATION_REASON_MAX_LENGTH = 500;

export interface ModerationReasonFormInput {
  readonly action: 'ban' | 'kick';
  readonly source: 'native' | 'case' | 'observed' | 'report';
  readonly reasonRequired: boolean;
  readonly departed?: boolean;
}

export interface ModerationReasonFormCopy {
  readonly title: string;
  readonly label: string;
  readonly effect: string;
  readonly maxLength: number;
}

function describeEffect({ action, source, departed }: ModerationReasonFormInput): string {
  const cases = ' Drasil will close all their open cases on this server.';
  if (action === 'kick') {
    if (departed) return 'They’ve already left. Only current members can be kicked.';
    const effect = 'They’ll be removed from the server but can rejoin with an invite.';
    return source === 'report' ? effect : effect + cases;
  }
  const queued = source === 'report' || source === 'observed';
  if (departed) {
    const action = queued ? 'queue a ban' : 'ban this account';
    return `They’ve already left. Drasil will ${action} by ID to prevent them from rejoining.${queued ? '' : cases}`;
  }
  if (queued)
    return 'Drasil will queue the ban. Once it takes effect, they can’t rejoin until the ban is lifted.';
  return 'They can’t rejoin until the ban is lifted.' + cases;
}

export function moderationReasonFormCopy(
  input: ModerationReasonFormInput
): ModerationReasonFormCopy {
  const action = input.action === 'ban' ? 'Ban' : 'Kick';
  return {
    title: input.departed && input.action === 'ban' ? 'Ban by ID' : `${action} member`,
    label: input.reasonRequired ? 'Reason (required)' : 'Reason (optional)',
    effect: describeEffect(input),
    maxLength: MODERATION_REASON_MAX_LENGTH,
  };
}
