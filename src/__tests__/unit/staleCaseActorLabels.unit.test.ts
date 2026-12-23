import { AdminActionType, type AdminAction } from '../../repositories/types';
import { formatAdminActionEvent } from '../../services/notificationPresentation/resolution';
import { formatAdminActionSummary } from '../../utils/adminActionSummary';

describe('automated inactivity actor rendering', () => {
  it('labels the case log entry instead of mentioning a raw id', () => {
    const line = formatAdminActionEvent(AdminActionType.CLOSE_NO_ACTION, 'drasil:stale-case', 1);
    expect(line).toContain('by Drasil inactivity policy');
    expect(line).not.toContain('<@');
  });

  it('labels case history entries', () => {
    const action = {
      admin_id: 'drasil:stale-case',
      action_type: AdminActionType.CLOSE_NO_ACTION,
      action_at: new Date('2026-12-01T00:00:00.000Z'),
      previous_status: null,
      new_status: null,
      notes: 'Closed automatically after 30 days without activity.',
    } as unknown as AdminAction;
    const summary = formatAdminActionSummary(action, 'history');
    expect(summary).toContain('by Drasil inactivity policy');
    expect(summary).not.toContain('<@');
  });
});
