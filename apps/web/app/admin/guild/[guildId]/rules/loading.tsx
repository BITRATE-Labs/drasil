import { PublicShell } from '@/components/workspace/PublicShell';

export default function LoadingRules() {
  return (
    <PublicShell>
      <main className="shell">
        <p role="status">Checking access and loading server rules…</p>
      </main>
    </PublicShell>
  );
}
