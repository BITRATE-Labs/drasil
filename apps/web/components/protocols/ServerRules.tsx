'use client';

import { useEffect, useRef, useState } from 'react';
import type { ProtocolEditorData, ProtocolScope } from '@/lib/protocolActions';
import { ProtocolEditor } from './ProtocolEditor';
import { editorKey, serverEditor } from './serverEditor';
import styles from './ServerRules.module.css';

interface RulesProps {
  readonly scope: ProtocolScope;
  readonly initial: ProtocolEditorData;
  readonly practice?: boolean;
  readonly backHref?: string;
}

export function ServerRules(props: RulesProps) {
  return <ScopedRules key={editorKey(props.scope, props.initial)} {...props} />;
}

function ScopedRules({ scope, initial, practice, backHref }: RulesProps) {
  const [data, replace] = useState(initial);
  const [message, lock] = useState('');
  const [ready, setReady] = useState(false);
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => setReady(true), []);
  useEffect(() => {
    if (message) notice.current?.focus();
  }, [message]);
  const editor = serverEditor(scope, data, { replace, lock });
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        {backHref && <a href={backHref}>{scope.caseId ? 'Back to case' : 'Back to settings'}</a>}
        {!data.canUseWorkspace && <p>{data.guildName}</p>}
        <h1>Rules for future cases</h1>
        <p>
          {data.canActivate
            ? 'Compare and rehearse before activation. Only future checks will change.'
            : 'Send a suggestion for administrator review. Only a server owner or administrator can activate a rule.'}
        </p>
        {scope.caseId && <p>This member’s access and case stay unchanged.</p>}
        {scope.caseId && !backHref && (
          <details className={styles.reference}>
            <summary>Case reference</summary>
            <p>
              Case <code>{scope.caseId}</code>
            </p>
          </details>
        )}
        {practice && (
          <p>
            Rules save to this local sandbox. <a href="/practice">Try the moderation demo</a>{' '}
            without saving changes.
          </p>
        )}
      </header>
      {message ? (
        <div className={styles.header} role="alert" ref={notice} tabIndex={-1}>
          <p>{message}</p>
          <button type="button" onClick={() => window.location.reload()}>
            Reload rules
          </button>
        </div>
      ) : (
        <ProtocolEditor key={editorKey(scope, data)} {...editor} disabled={!ready} />
      )}
    </div>
  );
}
