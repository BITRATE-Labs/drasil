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
  readonly prompt: string;
  readonly effect: string;
  readonly maxLength: number;
}

function describeEffect({ action, source, departed }: ModerationReasonFormInput): string {
  const resolvesCases = source === 'case' || source === 'native';
  if (action === 'kick') {
    if (departed) return 'This account has left the server. Only current members can be kicked.';
    const resolution =
      resolvesCases || source === 'observed' ? ' and resolves pending cases as kicked' : '';
    return `Submit kicks this member${resolution}. They can rejoin.`;
  }
  const submit =
    source === 'report' || source === 'observed' ? 'Submit queues a ban for' : 'Submit bans';
  const resolution = resolvesCases ? ' and resolves pending cases as banned' : '';
  const target = departed ? 'this account by ID' : 'this account';
  const departure = departed ? 'This account is no longer a member. ' : '';
  return `${departure}${submit} ${target}${resolution}. A ban prevents rejoining.`;
}

export function moderationReasonFormCopy(
  input: ModerationReasonFormInput
): ModerationReasonFormCopy {
  const action = input.action === 'ban' ? 'Ban' : 'Kick';
  return {
    title: `${action} user`,
    label: `${action} reason${input.reasonRequired ? '' : ' (optional)'}`,
    prompt: input.reasonRequired ? 'A reason is required.' : 'Add a reason or leave it blank.',
    effect: describeEffect(input),
    maxLength: MODERATION_REASON_MAX_LENGTH,
  };
}
