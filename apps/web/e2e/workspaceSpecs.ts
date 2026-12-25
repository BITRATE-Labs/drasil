// Keep database-backed suites out of fixture discovery, even when filtering by tag.
export const workspaceSpecs = [
  'moderation-workspace.spec.ts',
  'moderation-workspace-review.spec.ts',
  'moderation-workspace-availability.spec.ts',
  'moderation-workspace-inbox.spec.ts',
  'workspace-access.spec.ts',
  'workspace-entrypoints.spec.ts',
  'server-selection.spec.ts',
  'unified-inbox.spec.ts',
  'staff-review.spec.ts',
  'case-flow.spec.ts',
  'case-people.spec.ts',
  'case-rules.spec.ts',
  'report-ban.spec.ts',
  'message-cleanup.spec.ts',
  'restriction-audit.spec.ts',
];
