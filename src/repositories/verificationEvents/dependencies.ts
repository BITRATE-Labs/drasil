import { PrismaClient } from '../../db/prisma';
import type { VerificationEventRepository } from '../VerificationEventRepository';

export interface VerificationEventDependencies {
  readonly prisma: PrismaClient;
  readonly actions: Pick<VerificationEventRepository, 'findByUserAndServer'>;
}
