export function moderatorSession(expiresAt: number) {
  return {
    userId: 'actor',
    username: 'Moderator',
    avatarUrl: null,
    issuedAt: 0,
    expiresAt,
  };
}

export function workspaceOwner() {
  return {
    guildId: 'guild-1',
    userId: 'admin',
    present: true,
    owner: true,
    permissions: '8',
    roleIds: [],
  };
}
