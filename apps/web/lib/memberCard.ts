import type { CaseUserIdentity, MemberProfile } from '@drasil/contracts';
import { z } from 'zod';
import {
  caseUserIdentitySchema,
  caseStatusSchema,
  casePresenceStateSchema,
} from '@drasil/contracts';

export const memberCardSchema = z.object({
  guildId: z.string(),
  userId: z.string(),
  identity: caseUserIdentitySchema,
  bannerUrl: z.string().nullable(),
  presenceState: casePresenceStateSchema,
  recentCases: z.array(
    z.object({
      id: z.string(),
      status: caseStatusSchema,
      latestDetectionType: z.string().nullable(),
      createdAt: z.string().nullable(),
    })
  ),
  recentReports: z.array(
    z.object({ id: z.string(), status: z.string(), createdAt: z.string().nullable() })
  ),
  recentDetections: z.array(
    z.object({ id: z.string(), detectionType: z.string(), detectedAt: z.string().nullable() })
  ),
  recorded: z.boolean(),
  recentOutcomes: z.array(
    z.object({ id: z.string(), outcomeType: z.string(), occurredAt: z.string().nullable() })
  ),
});
export type MemberCard = z.infer<typeof memberCardSchema>;

export function parseMemberId(query: string): string | null {
  const value = query.trim();
  return /^\d{17,20}$/.test(value) ? value : (/^<@!?(\d{17,20})>$/.exec(value)?.[1] ?? null);
}

export function memberPath(guildId: string, userId: string): string {
  return '/admin/guild/' + encodeURIComponent(guildId) + '/members/' + encodeURIComponent(userId);
}

// The panel receives summaries for one server and no private notes or report bodies.
export function memberCard(
  guildId: string,
  userId: string,
  identity: CaseUserIdentity,
  bannerUrl: string | null,
  history: MemberProfile | null,
  presenceState: MemberCard['presenceState']
): MemberCard {
  return memberCardSchema.parse({
    guildId,
    userId,
    identity,
    presenceState,
    recorded: Boolean(history),
    bannerUrl,
    recentCases: history?.cases.slice(0, 3) ?? [],
    recentReports: history?.reports.slice(0, 3) ?? [],
    recentDetections: history?.detections.slice(0, 3) ?? [],
    recentOutcomes: history?.outcomes.slice(0, 3) ?? [],
  });
}
