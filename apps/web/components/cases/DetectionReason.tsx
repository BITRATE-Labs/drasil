import { detectionReasonText } from '@/lib/casePresentation';

interface DetectionReasonProps {
  readonly type: string;
  readonly reason: string;
}

export function DetectionReason({ type, reason }: DetectionReasonProps) {
  const text = detectionReasonText(type, reason);
  return (
    <>
      <span dir="auto">{text}</span>
      {text !== reason && (
        <details>
          <summary>Original record</summary>
          <p dir="auto">{reason}</p>
        </details>
      )}
    </>
  );
}
