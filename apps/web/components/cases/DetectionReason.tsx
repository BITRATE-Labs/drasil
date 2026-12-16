import { DiscordText } from '@/components/members/Person';
import { detectionReasonText } from '@/lib/casePresentation';

interface DetectionReasonProps {
  readonly type: string;
  readonly reason: string;
  readonly guildId?: string;
}

export function OriginalDetectionRecord({ reasons }: { readonly reasons: readonly string[] }) {
  if (!reasons.length) return null;
  return (
    <details>
      <summary>Original record</summary>
      {reasons.map((reason, index) => (
        <p key={index} dir="auto">
          {reason}
        </p>
      ))}
    </details>
  );
}

export function DetectionReason({ type, reason, guildId }: DetectionReasonProps) {
  const text = detectionReasonText(type, reason);
  return (
    <>
      <span dir="auto">
        <DiscordText text={text} guildId={guildId} />
      </span>
      {text !== reason && <OriginalDetectionRecord reasons={[reason]} />}
    </>
  );
}
