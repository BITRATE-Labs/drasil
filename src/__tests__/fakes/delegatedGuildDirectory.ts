export function singleGuildDirectory() {
  return {
    staffRoles: { loadRoleIds: async () => [] },
    guilds: {
      isActive: async () => true,
      listActive: async () => ({ guildIds: ['guild'], nextCursor: null }),
    },
  };
}
