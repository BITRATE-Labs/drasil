import { NextResponse, type NextRequest } from 'next/server';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import { loadWorkspaceAccess } from '@/lib/workspaceAccess';
import { classifyReadFailure, recordReadDependency } from '@/lib/readDiagnostics';
import { withReadRequestContext } from '@/lib/readRequestContext';
import { loadDiscordPerson } from '@/lib/memberDirectory';

const headers = { 'Cache-Control': 'private, no-store' };
export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ guildId: string; userId: string }> }
): Promise<NextResponse> {
  return withReadRequestContext({ operation: 'selected_workspace_read' }, async () => {
    try {
      const [session, token] = await Promise.all([
        getCurrentAdminSession(),
        getCurrentDiscordToken(),
      ]);
      const { guildId, userId } = await context.params;
      const access = await loadWorkspaceAccess(guildId, session, token);
      if (access.kind !== 'ready') {
        const status =
          access.kind === 'authentication_required'
            ? 401
            : access.kind === 'access_denied'
              ? 403
              : 503;
        const responseHeaders = new Headers(headers);
        if (access.kind === 'unavailable' && access.retryAfterSeconds)
          responseHeaders.set('Retry-After', String(access.retryAfterSeconds));
        return NextResponse.json({ code: access.kind }, { status, headers: responseHeaders });
      }
      const result = await loadDiscordPerson(guildId, userId);
      if (result.kind !== 'ready')
        return NextResponse.json(
          { code: result.kind },
          { status: result.kind === 'not_found' ? 404 : 503, headers }
        );
      return NextResponse.json(result.card, { headers });
    } catch (error) {
      recordReadDependency({
        ...classifyReadFailure(error),
        boundary: 'query',
        latencyMs: null,
        attempt: 1,
      });
      return NextResponse.json({ code: 'internal_error' }, { status: 500, headers });
    }
  });
}
