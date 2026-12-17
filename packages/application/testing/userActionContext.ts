import type { ActionContext } from '../src/context';

interface UserRequest {
  userId: string;
  source: string;
  guildId?: string;
  requestId?: string;
}

export function userActionContext({
  userId,
  source,
  guildId = 'guild',
  requestId = 'request',
}: UserRequest): ActionContext & { actor: { kind: 'user'; userId: string } } {
  return { guildId, requestId, source, actor: { kind: 'user', userId } };
}
