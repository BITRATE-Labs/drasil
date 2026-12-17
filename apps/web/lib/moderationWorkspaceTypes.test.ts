import { expect, it } from 'vitest';
import { workspaceItemDetailSchema } from './moderationWorkspaceTypes';
import { workspaceDetailSamples } from './workspaceItemDetailFixtures';

const { item: baseItem, policy, branches } = workspaceDetailSamples('complete source text');
it.each(branches)('validates the $kind payload and rejects a missing payload', (branch) => {
  const input = { ...branch, item: { ...baseItem, kind: branch.kind }, policy };
  expect(workspaceItemDetailSchema.safeParse(input).success).toBe(true);
  expect(
    workspaceItemDetailSchema.safeParse({ kind: branch.kind, item: input.item, policy }).success
  ).toBe(false);
});
it('requires a message when a reply is available', () => {
  expect(
    workspaceItemDetailSchema.safeParse({
      kind: 'support_attention',
      item: { ...baseItem, kind: 'support_attention' },
      policy,
      subtype: 'support_reply',
      caseData: null,
      reply: { kind: 'available' },
    }).success
  ).toBe(false);
});
