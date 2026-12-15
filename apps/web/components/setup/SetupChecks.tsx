import type { SetupChecklistItem } from '@drasil/contracts';
import type { AdminChannelGrant } from '@/lib/setupDashboardService';
import { AdminChannelPrivacy } from './AdminChannelPrivacy';
import { Timestamp } from '@/components/workspace/Timestamp';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import styles from './Settings.module.css';

const settingForCheck: Readonly<Record<string, string>> = {
  'case-role': 'caseRoleId',
  'admin-channel': 'adminChannelId',
  'verification-channel': 'verificationChannelId',
  'report-channel': 'reportInstructionsChannelId',
  'observed-channel': 'observedNotificationChannelId',
  'case-responders': 'caseResponderRoleIds',
  'report-ai-policy': 'reportAiMaxAction',
};

function CheckResults({
  checks,
  grants = [],
}: {
  readonly checks: readonly SetupChecklistItem[];
  readonly grants?: readonly AdminChannelGrant[];
}) {
  const grouped = new Set(grants.map((grant) => 'admin-channel-privacy-' + grant.key));
  const first = checks.find((check) => check.status === 'warning' && grouped.has(check.key));
  return (
    <ul className={styles.results}>
      {checks
        .filter((check) => check === first || check.status !== 'warning' || !grouped.has(check.key))
        .map((check) => (
          <li key={check.key}>
            {check.status !== 'ok' ? (
              <strong data-status={check.status}>
                {check.status === 'error' ? 'Error' : 'Warning'}
              </strong>
            ) : (
              <WorkspaceIcon name="check" />
            )}
            <div>
              <h3>
                {check.status !== 'ok' && settingForCheck[check.key] ? (
                  <a href={'#' + settingForCheck[check.key]}>{check.label}</a>
                ) : (
                  check.label
                )}
              </h3>
              {check === first ? <AdminChannelPrivacy grants={grants} /> : <p>{check.detail}</p>}
            </div>
          </li>
        ))}
    </ul>
  );
}

interface SetupChecksProps {
  readonly adminChannelWarnings: readonly AdminChannelGrant[];
  readonly checklist: readonly SetupChecklistItem[];
  readonly checkedAt: string;
  readonly ready: boolean;
}

export function SetupChecks({
  checklist,
  adminChannelWarnings,
  checkedAt,
  ready,
}: SetupChecksProps) {
  const passed = checklist.filter((check) => check.status === 'ok');
  const issues = [
    ...checklist.filter((check) => check.status === 'error'),
    ...checklist.filter((check) => check.status !== 'ok' && check.status !== 'error'),
  ];
  return (
    <section className={styles.diagnostics} aria-labelledby="checks-heading">
      <div className={styles.checkHeader}>
        <h2 id="checks-heading">
          {ready
            ? issues.length > 0
              ? 'Core setup complete'
              : 'All checks passed'
            : 'Setup incomplete'}
        </h2>
        <Timestamp value={checkedAt} prefix="Checked" compact />
      </div>
      {issues.length > 0 && <CheckResults checks={issues} grants={adminChannelWarnings} />}
      {passed.length > 0 && (
        <details>
          <summary>
            {passed.length} {passed.length === 1 ? 'check' : 'checks'} passed
          </summary>
          <CheckResults checks={passed} />
        </details>
      )}
    </section>
  );
}
