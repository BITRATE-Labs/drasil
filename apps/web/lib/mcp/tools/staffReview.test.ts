import { expect, it, vi } from 'vitest';
import { createStaffReviewIntentResolver } from '@drasil/application';
import { mcpWorkflowManifest } from '../manifest';
import { guildId, principal } from '../queryTestFixtures';
import { createCaseTools } from './cases';

const input = {
  guildId,
  idempotencyKey: 'key',
  cohort: 'rollout_closures_access_restored',
};
const entry = mcpWorkflowManifest.find((item) => item.id === 'request_staff_review')!;

it('advertises only the cohort and transport fields as a non-destructive moderation tool', () => {
  expect(entry).toMatchObject({
    toolName: 'drasil_request_staff_review',
    scope: 'drasil:moderate',
    delivery: 'direct',
    annotations: { destructiveHint: false, readOnlyHint: false },
  });
  const schema = entry.schema['~standard'].jsonSchema.input({ target: 'draft-07' });
  expect(schema.additionalProperties).toBe(false);
  expect(Object.keys(schema.properties as object).sort()).toEqual([
    'cohort',
    'guildId',
    'idempotencyKey',
  ]);
});

it('submits the cohort and rejects caller-supplied cases', async () => {
  const submit = vi.fn(async () => ({ state: 'confirmation_required' as const }));
  const tool = createCaseTools({ service: { submit } }).find((item) => item.id === entry.id)!;
  await tool.handler(principal, input);
  expect(submit).toHaveBeenCalledWith(principal, {
    workflowId: 'request_staff_review',
    guildId,
    idempotencyKey: 'key',
    input: { cohort: input.cohort },
  });
  for (const forged of [{ selection: [] }, { skipped: [] }, { caseId: 'x' }, { cohort: 'other' }])
    await expect(tool.handler(principal, { ...input, ...forged })).rejects.toThrow();
  expect(submit).toHaveBeenCalledTimes(1);
});

it('resolves an empty cohort without inventing work', async () => {
  const resolver = createStaffReviewIntentResolver({
    selectCohort: async () => ({ eligible: [], skipped: [] }),
  });
  expect(
    await resolver.resolve(principal, {
      workflowId: 'request_staff_review',
      guildId,
      idempotencyKey: 'key',
      input: { cohort: input.cohort },
    })
  ).toMatchObject({
    bindings: { staffReview: { selection: [], skipped: [] } },
    delivery: { kind: 'direct' },
    summary:
      'Mark 0 automatically closed cases for staff review. Member access, roles and threads are unchanged.',
  });
});
