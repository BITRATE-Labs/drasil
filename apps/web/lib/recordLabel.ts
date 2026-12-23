// Mirrors systemActorLabel in @drasil/application, which client bundles cannot import.
const systemActorLabels: Readonly<Record<string, string>> = {
  'drasil:captcha': 'Drasil security check',
  'drasil:stale-case': 'Drasil inactivity policy',
};

/** Automated actor ids render as product labels; other ids pass through unchanged. */
export function actorLabel(actorId: string): string {
  return systemActorLabels[actorId] ?? actorId;
}

export function recordLabel(value: string): string {
  const labels: Readonly<Record<string, string>> = {
    gpt_analysis: 'Content analysis',
    suspicious_content: 'Content check',
    user_report: 'Member report',
    admin_case: 'Moderator review',
    role_intake: 'Role assignment',
    honeypot_role: 'Trap role',
    reported_text: 'Reported message',
    reporter_text: 'Reporter statement',
    restricted: 'Restricted',
    verified: 'Verified',
    banned: 'Banned',
    kicked: 'Kicked',
    closed_no_action: 'Closed without action',
    drasil: 'Drasil',
    native_discord: 'Discord',
  };
  return labels[value] ?? value.replace(/_/g, ' ');
}
