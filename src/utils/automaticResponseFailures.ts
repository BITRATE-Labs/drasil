import type { AutomaticModerationResponse } from '@drasil/application';

export function notificationDeliveryFailure(): AutomaticModerationResponse {
  return {
    action: 'notify',
    outcome: 'failed',
    attention: 'required',
    caseId: null,
    updatedAt: new Date().toISOString(),
    failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
  };
}
