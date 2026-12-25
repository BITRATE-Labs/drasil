// Explicit legacy test-build boundary. Never imported by the release build.
import type { StaffReviewItem } from '@drasil/application';
import { PostgresStaffReviewPort as OriginalPort } from '../../lib/staffReviewDataAdapter';

export class PostgresStaffReviewPort extends OriginalPort {
  public async listOpen(): Promise<readonly StaffReviewItem[]> {
    return [];
  }
}
