import { ThreadChannel } from 'discord.js';
import { ReportIntake } from '../../repositories/types';

export const REPORT_USER_INITIATE_CUSTOM_ID = 'report_user_initiate';

export const REPORT_USER_TYPED_MODAL_ID = 'report_user_modal_submit';

export const REPORT_USER_TARGET_FIELD_ID = 'report_target_user_input';

export const REPORT_USER_REASON_FIELD_ID = 'report_reason';

export type ReportIntakeThreadChannel = Pick<ThreadChannel, 'id' | 'send'> &
  Partial<Pick<ThreadChannel, 'archived' | 'setArchived'>>;

export interface ReportIntakeAdminContext {
  intake: ReportIntake;
  thread: ReportIntakeThreadChannel | null;
  /** Whether the clicking user passes the report-intake staff check for this guild. */
  canModerate: boolean;
}

export type ReportIntakeAdminResponseMode = 'reply' | 'update';
