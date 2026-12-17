import { notFound, redirect } from 'next/navigation';
import { AccountControl } from '@/components/AccountControl';
import { PublicShell } from '@/components/workspace/PublicShell';
import { WorkspaceShell } from '@/components/workspace/WorkspaceShell';
import { ServerRules } from '@/components/protocols/ServerRules';
import { loadProtocolEditor } from '@/lib/protocolActions';
import { practiceAvailable } from '@/lib/practiceAvailable';
import { resolveSafeReturnPath } from '@/lib/safeReturn';

interface PageProps {
  readonly params: Promise<{ guildId: string }>;
  readonly searchParams: Promise<{ caseId?: string | string[]; returnTo?: string | string[] }>;
}

function returnPath(prefix: string, caseId: string | undefined, value?: string | string[]): string {
  if (!caseId) return prefix + '/setup';
  const canonical = prefix + '/cases/' + encodeURIComponent(caseId);
  const path = resolveSafeReturnPath(typeof value === 'string' ? value : null, canonical);
  const url = new URL(path, 'https://internal.invalid');
  if (
    url.pathname === canonical ||
    (url.pathname === prefix + '/inbox' && url.searchParams.get('selected') === 'case:' + caseId)
  )
    return path;
  return canonical;
}

function rulesRetryPath(prefix: string, caseId?: string, returnTo?: string | string[]) {
  const query = new URLSearchParams();
  if (caseId) {
    query.set('caseId', caseId);
    if (returnTo) query.set('returnTo', returnPath(prefix, caseId, returnTo));
  }

  return prefix + '/rules' + (caseId ? '?' + query : '');
}

export default async function RulesPage({ params, searchParams }: PageProps) {
  const { guildId } = await params;
  const { caseId, returnTo } = await searchParams;
  if (Array.isArray(caseId)) notFound();
  const prefix = '/admin/guild/' + encodeURIComponent(guildId);
  const scope = caseId === undefined ? { guildId } : { guildId, caseId };
  // Responders can suggest rules even when their role grants no general workspace access.
  const result = await loadProtocolEditor(scope);
  if (!result.ok) {
    if (result.code === 'invalid') notFound();

    const path = rulesRetryPath(prefix, caseId, returnTo);

    if (result.code === 'authentication_required')
      redirect('/api/auth/discord?' + new URLSearchParams({ returnTo: path }));
    return (
      <PublicShell>
        <main className="shell stack">
          <h1>Rules unavailable</h1>
          <p role="alert">{result.message}</p>
          <div className="actions">
            <a href={path}>Try again</a>
            <a href="/admin">Choose a server</a>
          </div>
        </main>
      </PublicShell>
    );
  }
  const data = result.value;
  const rules = (
    <ServerRules
      scope={scope}
      initial={data}
      practice={practiceAvailable()}
      backHref={data.canUseWorkspace ? returnPath(prefix, caseId, returnTo) : undefined}
    />
  );
  if (!data.canUseWorkspace)
    return (
      <PublicShell actions={<AccountControl username={data.username} avatarUrl={data.avatarUrl} />}>
        <main>{rules}</main>
      </PublicShell>
    );
  return (
    <WorkspaceShell
      guildId={guildId}
      guildName={data.guildName}
      guildIcon={data.guildIcon}
      sessionUsername={data.username}
      sessionAvatarUrl={data.avatarUrl}
      currentPage="rules"
    >
      {rules}
    </WorkspaceShell>
  );
}
