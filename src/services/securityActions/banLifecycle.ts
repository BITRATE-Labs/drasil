import {
  parseReportBanState,
  ReportBanTransition,
  reportBanTransitionPatch,
} from '../../utils/reportBanState';
import { getReportBanAttemptToken } from '../../repositories/ModerationActionRequestRepository';
import { ModerationActionRequest } from '../../repositories/types';
import type { SecurityActionDependencies } from './dependencies';

export async function saveBanPhase(
  deps: SecurityActionDependencies,
  request: ModerationActionRequest,
  transition: ReportBanTransition
): Promise<ModerationActionRequest> {
  const patch = reportBanTransitionPatch(transition);
  const saved = await deps.actionRequests?.transitionReportBan(
    request.id,
    transition,
    getReportBanAttemptToken(request)
  );
  if (!saved) throw new Error('Could not persist report ban operation.');
  const savedState = parseReportBanState(saved.metadata);
  if (
    (patch.report_ban_phase === 'preparing' || patch.report_ban_phase === 'enforcement_started') &&
    (savedState.report_ban_phase !== patch.report_ban_phase ||
      (patch.report_ban_phase === 'preparing' &&
        savedState.report_ban_preparation_id !== patch.report_ban_preparation_id) ||
      (patch.report_ban_phase === 'enforcement_started' &&
        savedState.report_ban_enforcement_id !== patch.report_ban_enforcement_id))
  )
    throw new Error('Report ban preparation ownership changed.');
  if (getReportBanAttemptToken(saved) !== getReportBanAttemptToken(request))
    throw new Error('Report ban preparation ownership changed.');
  return saved;
}

export async function releaseBanPreparation(
  deps: SecurityActionDependencies,
  request: ModerationActionRequest
): Promise<void> {
  const phase = parseReportBanState(request.metadata).report_ban_phase;
  if (phase !== 'preparing' && phase !== 'enforcement_started') return;
  const released = await deps.actionRequests?.releaseReportBanPreparation(
    request.id,
    phase,
    getReportBanAttemptToken(request)
  );
  if (!released) throw new Error('Could not release report ban preparation.');
}
