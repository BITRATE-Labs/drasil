import { DiscordText } from '@/components/members/Person';
import { detectionReasonText } from '@/lib/casePresentation';

interface DetectionReasonProps {
  readonly type: string;
  readonly reason: string;
  readonly guildId?: string;
}

export function DetectionReason({ type, reason, guildId }: DetectionReasonProps) {
  const text = detectionReasonText(type, reason);
  return (
    <>
      <span dir="auto">
        <DiscordText text={text} guildId={guildId} />
      </span>
      {text !== reason && (
        <details>
          <summary>Original record</summary>
          <p dir="auto">{reason}</p>
        </details>
      )}
    </>
  );
}
