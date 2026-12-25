import type { StaffReviewItem } from '@drasil/application';
import { createActiveCaseDataAdapter } from './activeCaseDataAdapter';
import { PostgresStaffReviewPort } from './staffReviewDataAdapter';

export interface StaffReviewEntry extends StaffReviewItem {
  readonly displayLabel: string;
}

/** Run only after checking this server's current workspace access. Keeps the port's order. */
export async function loadStaffReviews(guildId: string): Promise<StaffReviewEntry[]> {
  try {
    const items = await new PostgresStaffReviewPort().listOpen(guildId);
    if (!items.length) return [];
    const cases = await createActiveCaseDataAdapter().listCasesById(
      guildId,
      items.map((item) => item.caseId)
    );
    const labels = new Map(cases.map((item) => [item.id, item.userIdentity.displayLabel]));
    return items.map((item) => ({ ...item, displayLabel: labels.get(item.caseId) ?? item.userId }));
  } catch (error) {
    // The inbox must still load without this list.
    console.error('Staff review list unavailable', error);
    return [];
  }
}
