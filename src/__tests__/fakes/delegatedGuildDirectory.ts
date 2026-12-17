import type {
  ConnectionGrant,
  CreateConnectionInput,
  DelegatedPrincipal,
  DelegationStore,
} from '@drasil/application';

export function singleGuildDirectory() {
  return {
    staffRoles: { loadRoleIds: async () => [] },
    guilds: {
      isActive: async () => true,
      listActive: async () => ({ guildIds: ['guild'], nextCursor: null }),
    },
  };
}

export function singleGuildConnection(
  scopes: CreateConnectionInput['scopes']
): CreateConnectionInput {
  return {
    userId: 'actor',
    clientId: 'client',
    selection: { mode: 'selected', guildIds: ['guild'] },
    scopes,
  };
}

export function principalFromGrant(grant: ConnectionGrant): DelegatedPrincipal {
  return {
    userId: grant.userId,
    clientId: grant.clientId,
    connectionId: grant.connectionId,
    grantVersion: grant.version,
    scopes: grant.scopes,
  };
}

export async function connectSingleGuild(
  store: Pick<DelegationStore, 'createConnection'>,
  scopes: CreateConnectionInput['scopes']
) {
  return principalFromGrant(await store.createConnection(singleGuildConnection(scopes)));
}
