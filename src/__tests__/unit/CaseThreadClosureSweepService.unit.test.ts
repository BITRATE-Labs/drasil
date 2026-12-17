import { CaseThreadClosureSweepService } from '../../services/CaseThreadClosureSweepService';
import { VerificationEvent, VerificationStatus } from '../../repositories/types';
import { verificationReferences } from '../fakes/verificationEvents';

const buildVerificationEvent = (overrides: Partial<VerificationEvent> = {}): VerificationEvent => ({
  ...verificationReferences(overrides, {
    id: 'case-1',
    thread_id: 'thread-1',
    private_evidence_thread_id: 'evidence-thread-1',
  }),
  status: overrides.status ?? VerificationStatus.CLOSED_NO_ACTION,
  case_revision: overrides.case_revision ?? 0,
  created_at: overrides.created_at ?? new Date(),
  updated_at: overrides.updated_at ?? new Date(),
  resolved_at: overrides.resolved_at ?? new Date(),
  resolved_by: overrides.resolved_by ?? 'admin-1',
  notes: overrides.notes ?? null,
  metadata: overrides.metadata ?? null,
});

describe('CaseThreadClosureSweepService (unit)', () => {
  it('dry-runs resolved thread cleanup without executing closures', async () => {
    const verificationEvent = buildVerificationEvent();
    const verificationRepo = {
      findResolvedWithThreadsByServer: jest.fn().mockResolvedValue([verificationEvent]),
    } as any;
    const threadManager = {
      closeResolvedVerificationThreads: jest.fn().mockResolvedValue({
        closedAny: false,
        results: [
          {
            threadId: 'thread-1',
            threadKind: 'case',
            wouldClose: true,
            closed: false,
            alreadyClosed: false,
            missing: false,
            error: null,
          },
        ],
      }),
    } as any;
    const service = new CaseThreadClosureSweepService(verificationRepo, threadManager);

    const report = await service.sweepResolvedCaseThreads({ serverId: 'guild-1' });

    expect(threadManager.closeResolvedVerificationThreads).toHaveBeenCalledWith(verificationEvent, {
      execute: false,
    });
    expect(report.execute).toBe(false);
    expect(report.wouldCloseThreads).toBe(1);
    expect(report.closedThreads).toBe(0);
  });

  it('executes resolved thread cleanup when requested', async () => {
    const verificationEvent = buildVerificationEvent();
    const verificationRepo = {
      findResolvedWithThreadsByServer: jest.fn().mockResolvedValue([verificationEvent]),
    } as any;
    const threadManager = {
      closeResolvedVerificationThreads: jest.fn().mockResolvedValue({
        closedAny: true,
        results: [
          {
            threadId: 'thread-1',
            threadKind: 'case',
            wouldClose: true,
            closed: true,
            alreadyClosed: false,
            missing: false,
            error: null,
          },
        ],
      }),
    } as any;
    const service = new CaseThreadClosureSweepService(verificationRepo, threadManager);

    const report = await service.sweepResolvedCaseThreads({ serverId: 'guild-1', execute: true });

    expect(threadManager.closeResolvedVerificationThreads).toHaveBeenCalledWith(verificationEvent, {
      execute: true,
    });
    expect(report.execute).toBe(true);
    expect(report.closedThreads).toBe(1);
  });
});
