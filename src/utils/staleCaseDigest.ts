import type {
  CaseAutoDismissalOutcome,
  UnreportedCaseAutoDismissal,
} from '../repositories/CaseAutoDismissalRepository';
import type { VerificationEvent } from '../repositories/types';
import {
  ROLLOUT_BACKLOG_EXCEPTION,
  type StaleCaseWarning,
} from '../services/staleCaseDismissal/policy';
import { caseLink, MESSAGE_LIMIT, reviewTime } from './caseReviewPresentation';
import { readCaseMetadata } from '@drasil/application';

type SettledOutcome = Extract<
  CaseAutoDismissalOutcome,
  'access_restored' | 'already_unrestricted' | 'departed'
>;

const SETTLED_COPY: Record<SettledOutcome, string> = {
  access_restored: 'Access restored',
  already_unrestricted: 'Already unrestricted',
  departed: 'Left the server',
};

interface DigestLine {
  readonly text: string;
  readonly warning?: StaleCaseWarning;
  readonly dismissalId?: string;
}

/** One Discord message and exactly the entries whose delivery it proves. */
export interface DigestMessage {
  content: string;
  readonly warnings: StaleCaseWarning[];
  readonly dismissalIds: string[];
}

function isSettled(
  dismissal: UnreportedCaseAutoDismissal
): dismissal is UnreportedCaseAutoDismissal & { outcome: SettledOutcome } {
  return dismissal.outcome !== null && dismissal.outcome in SETTLED_COPY;
}

/** Warnings and unsettled closures may need a decision; settled closures are a record only. */
export function staleCasesNeedStaff(input: {
  readonly warnings: readonly StaleCaseWarning[];
  readonly dismissals: readonly UnreportedCaseAutoDismissal[];
}): boolean {
  return input.warnings.length > 0 || input.dismissals.some((entry) => !isSettled(entry));
}

function staffReviewState(dismissal: UnreportedCaseAutoDismissal): string {
  const detail = readCaseMetadata(dismissal.detail);
  if (dismissal.outcome === 'unknown') return 'Access not confirmed';
  if (dismissal.outcome === 'partial') return 'Case closed · roles partly restored';
  if (detail.case_open === true) return 'Case still open · dismissal failed';
  if (detail.case_role_present === true) return 'Case closed · case role still applied';
  return 'Case closed · dismissal failed';
}

function memberLine(
  event: VerificationEvent,
  adminChannelId: string,
  ...parts: (string | false)[]
): string {
  return [`- <@${event.user_id}>`, caseLink(event, adminChannelId), ...parts]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
}

/** An earlier send of this entry was never confirmed or released, so staff may have seen it. */
function possibleRepeat(dismissal: UnreportedCaseAutoDismissal): string | false {
  return dismissal.report_attempts > 0 && 'May repeat an earlier report';
}

function warningException(dismissal: UnreportedCaseAutoDismissal): string | false {
  if (dismissal.warning_exception === null) return false;
  return dismissal.warning_exception === ROLLOUT_BACKLOG_EXCEPTION
    ? 'Overdue backlog · 7-day warning period not applied'
    : '7-day warning period not applied';
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function settledSummary(settled: readonly { outcome: SettledOutcome }[]): string {
  const count = (outcome: SettledOutcome): number =>
    settled.filter((entry) => entry.outcome === outcome).length;
  const parts = [
    `${count('access_restored')} regained access`,
    `${count('already_unrestricted')} already unrestricted`,
    `${count('departed')} left the server`,
  ].filter((part) => !part.startsWith('0 '));
  return [`Closed automatically for inactivity · ${plural(settled.length, 'case')}`, ...parts].join(
    ' · '
  );
}

export function staleCaseLines(input: {
  readonly warnings: readonly StaleCaseWarning[];
  readonly dismissals: readonly UnreportedCaseAutoDismissal[];
  readonly deferredWarnings?: number;
  readonly adminChannelId: string;
}): DigestLine[] {
  const { warnings, dismissals, adminChannelId } = input;
  const settled = dismissals.filter(isSettled);
  const review = dismissals.filter((dismissal) => !isSettled(dismissal));
  const lines: DigestLine[] = [];
  if (review.length) {
    lines.push({ text: 'Automatic closures need staff review' });
    for (const dismissal of review)
      lines.push({
        text: memberLine(
          dismissal.verification_events,
          adminChannelId,
          staffReviewState(dismissal),
          warningException(dismissal),
          possibleRepeat(dismissal)
        ),
        dismissalId: dismissal.id,
      });
  }
  if (settled.length) {
    lines.push({ text: settledSummary(settled) });
    for (const dismissal of settled)
      lines.push({
        text: memberLine(
          dismissal.verification_events,
          adminChannelId,
          SETTLED_COPY[dismissal.outcome],
          warningException(dismissal),
          possibleRepeat(dismissal)
        ),
        dismissalId: dismissal.id,
      });
  }
  if (warnings.length) {
    lines.push({
      text: 'Closing automatically · reply in the case thread or take any case action to keep a case open',
    });
    for (const warning of warnings)
      lines.push({
        text: memberLine(
          warning.event,
          adminChannelId,
          `Closing automatically <t:${Math.floor(warning.closesAt.getTime() / 1000)}:D>`,
          `Last activity ${reviewTime(warning.lastActivityAt.getTime())}`
        ),
        warning,
      });
  }
  if (input.deferredWarnings)
    lines.push({
      text: `${plural(input.deferredWarnings, 'more case')} will be listed in later reminders`,
    });
  return lines;
}

/** Every entry is listed; overflow continues in further messages instead of truncating. */
export function packDigest(
  first: string,
  continuationHeading: string,
  lines: readonly DigestLine[]
): DigestMessage[] {
  const messages: DigestMessage[] = [{ content: first, warnings: [], dismissalIds: [] }];
  for (const line of lines) {
    let current = messages[messages.length - 1];
    if (current.content.length + 1 + line.text.length > MESSAGE_LIMIT) {
      current = { content: continuationHeading, warnings: [], dismissalIds: [] };
      messages.push(current);
    }
    current.content += `\n${line.text}`;
    if (line.warning) current.warnings.push(line.warning);
    if (line.dismissalId) current.dismissalIds.push(line.dismissalId);
  }
  return messages;
}
