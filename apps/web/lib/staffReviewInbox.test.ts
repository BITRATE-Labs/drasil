import { beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ open: vi.fn(), cases: vi.fn() }));
vi.mock('./staffReviewDataAdapter', () => ({
  PostgresStaffReviewPort: class {
    listOpen = m.open;
  },
}));
vi.mock('./activeCaseDataAdapter', () => ({
  createActiveCaseDataAdapter: () => ({ listCasesById: m.cases }),
}));
import { loadStaffReviews } from './staffReviewInbox';

beforeEach(() => vi.resetAllMocks());

it('keeps the recorded order and names members from the case records', async () => {
  m.open.mockResolvedValue([
    { caseId: 'case-2', userId: 'member-2' },
    { caseId: 'case-3', userId: 'member-3' },
    { caseId: 'case-1', userId: 'member-1' },
  ]);
  m.cases.mockResolvedValue([
    { id: 'case-1', userIdentity: { displayLabel: 'Synthetic one' } },
    { id: 'case-2', userIdentity: { displayLabel: 'Synthetic two' } },
  ]);
  expect(await loadStaffReviews('guild-1')).toEqual([
    { caseId: 'case-2', userId: 'member-2', displayLabel: 'Synthetic two' },
    { caseId: 'case-3', userId: 'member-3', displayLabel: 'member-3' },
    { caseId: 'case-1', userId: 'member-1', displayLabel: 'Synthetic one' },
  ]);
  expect(m.open).toHaveBeenCalledWith('guild-1');
  expect(m.cases).toHaveBeenCalledWith('guild-1', ['case-2', 'case-3', 'case-1']);
});

it('reads no case records when nothing is marked', async () => {
  m.open.mockResolvedValue([]);
  expect(await loadStaffReviews('guild-1')).toEqual([]);
  expect(m.cases).not.toHaveBeenCalled();
});

it('returns no rows when the list cannot be read, so the inbox still loads', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  m.open.mockRejectedValue(new Error('unavailable'));
  expect(await loadStaffReviews('guild-1')).toEqual([]);
  expect(logged).toHaveBeenCalled();
});
