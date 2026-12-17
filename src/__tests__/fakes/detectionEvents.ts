import { DetectionType } from '../../repositories/types';

export function initialSuspiciousDetection(guildId: string, userId: string) {
  return {
    server_id: guildId,
    user_id: userId,
    detection_type: DetectionType.SUSPICIOUS_CONTENT,
    confidence: 0.8,
    reasons: ['Initial detection'],
    detected_at: new Date(),
  };
}
