import { formatAdminActionSummary } from './adminActionSummary';
import { VerificationEventWithActions, AdminAction } from '../repositories/types';

export class VerificationHistoryFormatter {
  static formatHistory(
    events: VerificationEventWithActions[],
    userId: string,
    includeMarkdown = true
  ): string {
    let output = includeMarkdown
      ? `# Verification History for <@${userId}>\n\n`
      : `Verification History for @${userId}\n\n`;

    for (const event of events) {
      output += this.formatVerificationEvent(event, includeMarkdown);
      output += '\n';
    }

    return output;
  }

  private static formatVerificationEvent(
    event: VerificationEventWithActions,
    includeMarkdown: boolean
  ): string {
    const timestamp = new Date(event.created_at).toLocaleString();
    let output = includeMarkdown ? `## ${timestamp}\n` : `=== ${timestamp} ===\n`;

    output += `Status: ${event.status}\n`;

    if (event.thread_id) {
      output += `Thread: <#${event.thread_id}>\n`;
    }

    if (event.notes) {
      output += `Notes: ${event.notes}\n`;
    }

    if (event.actions.length > 0) {
      output += '\nActions:\n';
      for (const action of event.actions) {
        output += this.formatAdminAction(action, includeMarkdown);
      }
    }

    return output;
  }

  private static formatAdminAction(action: AdminAction, includeMarkdown: boolean): string {
    const output = formatAdminActionSummary(action, 'history', includeMarkdown);
    return includeMarkdown ? `- ${output}\n` : `* ${output}\n`;
  }

  static formatForDiscord(events: VerificationEventWithActions[], userId: string): string {
    return this.formatHistory(events, userId, true);
  }

  static formatForFile(events: VerificationEventWithActions[], userId: string): string {
    return this.formatHistory(events, userId, false);
  }
}
