import { DiscordText, PersonLink } from '@/components/members/Person';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { formatDetectionType } from '@/lib/casePresentation';
import type { CaseWorkspaceData } from '@/lib/moderationWorkspaceTypes';
import styles from './CaseWorkspaceView.module.css';

export function CaseOpening({ data }: { data: CaseWorkspaceData }) {
  const { opening, detail, actorUserId } = data;
  if (!opening) return null;
  function person(who: { id: string; name: string | null } | null) {
    return who ? (
      <PersonLink
        guildId={detail.guildId}
        userId={who.id}
        label={who.id === actorUserId ? 'You' : who.name}
      />
    ) : null;
  }
  const opener = person(opening.openedBy);
  const reporter = person(opening.reportedBy);
  const assigner = person(opening.assignedBy);
  const source = {
    report: reporter ? <>Report from {reporter}</> : 'Member report',
    moderator: null,
    role: assigner ? <>Role assigned by {assigner}</> : 'Role assignment',
    automatic: formatDetectionType(opening.detectionType),
  }[opening.source];
  const human = opener || opening.source === 'moderator';
  const title = human ? <>{opener || 'A moderator'} opened this case</> : source;
  return (
    <div className={styles.opening}>
      <h2>
        <WorkspaceIcon
          name={human ? 'person' : opening.source === 'report' ? 'message' : 'shield'}
          size={18}
        />
        <span>{title}</span>
      </h2>
      {human && source && <p className={styles.origin}>{source}</p>}
      {opening.reason && (
        <div className={styles.reason}>
          <strong>Reason</strong>
          <p dir="auto">
            <DiscordText guildId={detail.guildId} text={opening.reason} />
          </p>
        </div>
      )}
    </div>
  );
}
