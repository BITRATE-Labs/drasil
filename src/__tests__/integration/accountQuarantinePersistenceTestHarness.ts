import { PrismaClient } from '../../db/prisma';
import { getPrismaClient } from '../testDb';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  VerificationStatus,
  CaseKind,
  CaseAttentionState,
  CaseContainmentStatus,
} from '../../repositories/types';

export function setupAccountQuarantine() {
  let prisma: PrismaClient;

  beforeEach(() => {
    prisma = getPrismaClient();
  });

  async function pendingCase(serverId: string, userId: string, username: string) {
    const servers = new ServerRepository(prisma);
    const users = new UserRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    await servers.getOrCreateServer(serverId);
    await users.getOrCreateUser(userId, username);
    const verification = await verifications.createFromDetection(
      null,
      serverId,
      userId,
      VerificationStatus.PENDING
    );
    return { verifications, verification };
  }

  return { pendingCase, getContext: () => ({ prisma }) };
}

export function parkedCaseState(moderator: string) {
  return {
    case_kind: CaseKind.COMPROMISED_ACCOUNT,
    attention_state: CaseAttentionState.PARKED,
    containment_status: CaseContainmentStatus.CONTAINED,
    parked_at: new Date(),
    parked_by: moderator,
  };
}
