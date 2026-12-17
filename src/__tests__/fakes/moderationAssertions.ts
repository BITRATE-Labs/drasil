import type { VerificationStatus } from '../../repositories/types';
import type { IThreadManager } from '../../services/ThreadManager';
import type { INotificationManager } from '../../services/NotificationManager';

export function expectCaseResolution(
  {
    threadManager,
    verificationEvent,
    moderator,
    notificationManager,
  }: {
    threadManager: Pick<IThreadManager, 'resolveVerificationThread'>;
    verificationEvent: { id: string };
    moderator: { id: string };
    notificationManager: Pick<
      INotificationManager,
      'logActionToMessage' | 'updateNotificationButtons'
    >;
  },
  status: VerificationStatus
) {
  expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
    expect.objectContaining({ id: verificationEvent.id }),
    status,
    moderator.id
  );
  expect(notificationManager.logActionToMessage).toHaveBeenCalled();
  expect(notificationManager.updateNotificationButtons).toHaveBeenCalled();
}
