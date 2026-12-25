import { workflowDefinitions, type WorkflowFamily } from './commands';
import type { IntentResolver } from './types';
import { ActionDeniedError } from '../results';

interface HumanIntentResolvers {
  cases: IntentResolver;
  reports: IntentResolver;
  setup: IntentResolver;
  containment: IntentResolver;
  /** Web only; other runtimes deny this family as unsupported. */
  staffReview?: IntentResolver;
}
const resolverByFamily: Record<WorkflowFamily, keyof HumanIntentResolvers> = {
  cases: 'cases',
  reports: 'reports',
  detections: 'reports',
  reportReview: 'reports',
  setup: 'setup',
  operations: 'setup',
  cleanup: 'containment',
  quarantine: 'containment',
  captcha: 'containment',
  attention: 'containment',
  staffReview: 'staffReview',
};
/** Both runtimes use the same closed family routing and preserve revalidation context. */
export function createHumanIntentResolver(resolvers: HumanIntentResolvers): IntentResolver {
  return {
    resolve(principal, invocation, context): ReturnType<IntentResolver['resolve']> {
      const family = workflowDefinitions.find((w) => w.id === invocation.workflowId)?.family;
      const selected = family && resolvers[resolverByFamily[family]];
      if (!selected) throw new ActionDeniedError('unsupported_workflow');
      return selected.resolve(principal, invocation, context);
    },
  };
}
