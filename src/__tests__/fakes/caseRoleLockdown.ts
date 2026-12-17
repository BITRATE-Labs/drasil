export function enabledLockdown(checkedAt: Date) {
  return {
    guildId: 'guild-1',
    checkedAt,
    enabled: true,
    allowedChannelIds: [],
    allowedCategoryIds: [],
    autoAllowedChannelIds: [],
    issues: [],
    plannedActions: [],
    appliedActions: [],
    failedActions: [],
    syncedAllowedChannels: [],
    unsyncedAllowedChannels: [],
    errorCount: 0,
    warningCount: 0,
  };
}
