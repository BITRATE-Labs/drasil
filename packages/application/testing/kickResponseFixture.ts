export function kickWithFailedNotification(outcome: string) {
  return {
    action: 'kick',
    outcome,
    updatedAt: '2026-11-11T00:00:00.000Z',
    failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
    attention: 'required',
    caseId: null,
  };
}
