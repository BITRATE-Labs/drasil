import {
  activateProtocolEdit,
  compareProtocolEdit,
  loadProtocolEditor,
  rehearseProtocolEdit,
  reviewProtocolSuggestion,
  type ProtocolEditorData,
  type ProtocolResult,
  type ProtocolScope,
} from '@/lib/protocolActions';
import { ComparisonExpired, type ProtocolEditorProps } from './editorRequest';

interface ServerHandle {
  readonly id: string;
  readonly scope: ProtocolScope;
}
interface EditorEvents {
  readonly replace: (data: ProtocolEditorData) => void;
  readonly lock: (message: string) => void;
}

export function editorKey(scope: ProtocolScope, data: ProtocolEditorData): string {
  return [scope.guildId, scope.caseId, data.actorId, data.canActivate].join(':');
}

export function serverEditor(
  scope: ProtocolScope,
  data: ProtocolEditorData,
  events: EditorEvents
): ProtocolEditorProps<ServerHandle, ServerHandle> {
  const { current, history, channels, canActivate, actorId, prerequisites } = data;
  const viewer = { actorId, canActivate, channelDigest: data.channelDigest };
  async function refresh(activated: boolean): Promise<void> {
    const next = await loadProtocolEditor(scope).catch(() => null);
    if (!next?.ok || editorKey(scope, next.value) !== editorKey(scope, data)) {
      if (!activated && (!next || (!next.ok && next.code === 'unavailable'))) return;
      events.lock(
        activated
          ? 'Rule activated. Reload to see the current server settings.'
          : 'Access changed. Reload to check your account and permissions.'
      );
      return;
    }
    events.replace(next.value);
  }

  async function checked<T>(action: Promise<ProtocolResult<T>>, suggestion = false): Promise<T> {
    const result = await action.catch(() => null);
    if (!result) throw new Error('Could not reach Drasil. Try again.');
    if (result.ok) return result.value;
    if (result.code === 'authentication_required' || result.code === 'access_denied') {
      events.lock(result.message);
    }
    if (result.code === 'changed' || result.code === 'setup_required') {
      await refresh(false);
      throw new ComparisonExpired(
        suggestion && result.code === 'changed'
          ? 'This suggestion is out of date. Start a new comparison with the current rule and setup.'
          : result.message
      );
    }
    throw new Error(result.message);
  }

  return {
    scope: 'server',
    current,
    history,
    channels,
    canActivate,
    prerequisites,
    // A case may be unrelated to either rule. Never presume a cause or a desired change.
    initialText: '',
    suggestions: canActivate
      ? {
          entries: data.suggestions,
          async review(id, revision) {
            const result = await checked(
              reviewProtocolSuggestion(scope, id, revision, viewer),
              true
            );
            return {
              authorId: result.authorId,
              caseHref: result.scope.caseId
                ? `/admin/guild/${encodeURIComponent(result.scope.guildId)}/cases/${encodeURIComponent(result.scope.caseId)}`
                : undefined,
              comparison: result.comparison,
              draft: { scope: result.scope, id: result.draft },
            };
          },
        }
      : undefined,
    async compare(request, revision) {
      const result = await checked(compareProtocolEdit(scope, request, revision, viewer));
      if (result.kind !== 'comparison') return result;
      return { ...result, draft: { scope, id: result.draft } };
    },
    async rehearse(draft) {
      const id = await checked(rehearseProtocolEdit(draft.scope, draft.id));
      return { scope: draft.scope, id };
    },
    async activate(proof, revision) {
      if (!canActivate)
        throw new Error('Only a server owner or administrator can activate a rule.');
      await checked(activateProtocolEdit(proof.scope, proof.id, revision));
      await refresh(true);
    },
  };
}
