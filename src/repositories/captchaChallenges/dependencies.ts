import { PrismaClient } from '../../db/prisma';
import type { CaptchaChallengeRepository } from '../CaptchaChallengeRepository';

export interface ChallengeDependencies {
  readonly prisma: PrismaClient;
  readonly actions: Pick<CaptchaChallengeRepository, 'findByCaseId' | 'findById'>;
}
