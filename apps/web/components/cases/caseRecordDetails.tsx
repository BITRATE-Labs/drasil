import type { ReactNode } from 'react';
import type { CaseDetail } from '@drasil/contracts';
import { Timestamp } from '@/components/workspace/Timestamp';

interface RecordDetails {
  readonly className: string;
  readonly detail: Pick<CaseDetail, 'id' | 'updatedAt'>;
  readonly memberId?: string;
  readonly loadedAt?: string;
  readonly activity?: ReactNode;
}

export function renderCaseRecordDetails({
  className,
  detail,
  memberId,
  loadedAt,
  activity,
}: RecordDetails) {
  return (
    <details className={className}>
      <summary>Record details</summary>
      <dl>
        <dt>Case ID</dt>
        <dd>{detail.id}</dd>
        {memberId !== undefined && (
          <>
            <dt>Member ID</dt>
            <dd>{memberId}</dd>
          </>
        )}
        <dt>Last queue update</dt>
        <dd>
          <Timestamp value={detail.updatedAt} />
        </dd>
        {loadedAt !== undefined && (
          <>
            <dt>Workspace loaded</dt>
            <dd>
              <Timestamp value={loadedAt} />
            </dd>
          </>
        )}
      </dl>
      {activity}
    </details>
  );
}
