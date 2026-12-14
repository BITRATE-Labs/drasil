import { selectCaseReviews, type CaseReviewFacts } from './reviewPriority';

describe('case review priority', () => {
  it('uses transitive ordering for failures with activity, stable ties and assigned deadlines', () => {
    const a: CaseReviewFacts = {
      id: 'a',
      dueAt: 100,
      activity: 'reply',
      activityAt: 300,
      failure: 'contact',
    };
    const b: CaseReviewFacts = { id: 'b', dueAt: 200, failure: 'contact' };
    const c: CaseReviewFacts = {
      id: 'c',
      dueAt: 300,
      activity: 'reply',
      activityAt: 500,
      failure: 'contact',
    };
    const d: CaseReviewFacts = { id: 'd', dueAt: 300, failure: 'contact' };
    for (const cases of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ]) {
      const result = selectCaseReviews(
        [
          d,
          ...cases,
          { id: 'wait-b', dueAt: 1000 },
          { id: 'wait-a', dueAt: 1000 },
          { id: 'old', dueAt: 2, olderRestriction: true },
          {
            id: 'scheduled',
            dueAt: 10,
            olderRestriction: true,
            reviewAfter: 600,
            ownerId: 'owner',
          },
        ],
        600
      );
      expect(result.actionable.map(({ item }) => item.id)).toEqual([
        'a',
        'b',
        'c',
        'd',
        'scheduled',
        'old',
      ]);
      expect(result.waiting.map(({ item }) => item.id)).toEqual(['wait-a', 'wait-b']);
    }
  });

  it('puts failures and current evidence ahead of decisions, with passive waits separate', () => {
    const cases: CaseReviewFacts[] = [
      { id: 'old', dueAt: 1, olderRestriction: true },
      { id: 'wait', dueAt: 17 },
      { id: 'prior', dueAt: 2, olderRestriction: true, ownerId: 'a', reviewAfter: 15 },
      { id: 'due', dueAt: 10 },
      { id: 'evidence', dueAt: 15, activity: 'evidence', activityAt: 8 },
      { id: 'reply', dueAt: 21, activity: 'reply', activityAt: 9, reviewAfter: 19 },
      { id: 'contact', dueAt: 20, failure: 'contact', reviewAfter: 18 },
      { id: 'protection', dueAt: 17, failure: 'protection', activity: 'reply' },
    ];
    const { actionable, waiting } = selectCaseReviews(cases, 10);
    expect(actionable.map(({ reason }) => reason)).toEqual([
      'protection',
      'contact',
      'reply',
      'evidence',
      'decision',
      'overdue',
    ]);
    expect(waiting.map(({ item, reason }) => [item.id, reason])).toEqual([
      ['prior', 'scheduled'],
      ['wait', 'waiting'],
    ]);
    expect(cases[0].id).toBe('old');
  });

  it('brings a scheduled review back at its exact deadline with its actual owner', () => {
    const item = { id: 'prior', dueAt: 1, olderRestriction: true, ownerId: 'a', reviewAfter: 15 };
    expect(selectCaseReviews([item], 14).actionable).toEqual([]);
    expect(selectCaseReviews([item], 15).actionable).toEqual([
      { item, reason: 'overdue', dueAt: 15 },
    ]);
  });
});
