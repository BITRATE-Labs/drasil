import type { DelegatedPrincipal } from '../src/delegation/types';

export function delegatedActor(scopes: DelegatedPrincipal['scopes']): DelegatedPrincipal {
  return {
    userId: 'actor',
    clientId: 'client',
    connectionId: 'connection',
    grantVersion: 1,
    scopes,
  };
}
