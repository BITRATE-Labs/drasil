import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

import type {
  createCaptchaCompletionStore,
  DelegationDatabase,
} from '../../../packages/application/src/postgres';
import type {
  ActionContext,
  CaptchaBoundAttemptInput,
  CaptchaCompletionInput,
} from '../../../packages/application/src';
import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import {
  CaptchaProvider,
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
} from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import { createCaptchaCase } from './captchaChallengeRepositoryTestHarness';

export function captchaDatabase(
  pool: Pool,
  observeQuery?: (text: string) => void
): DelegationDatabase {
  return {
    async query(text, values) {
      return pool.query(text, values ? [...values] : undefined);
    },
    async transaction(operation) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query("set local lock_timeout = '3s'");
        const result = await operation({
          async query(text, values) {
            observeQuery?.(text);
            return client.query(text, values ? [...values] : undefined);
          },
        });
        await client.query('commit');
        return result;
      } catch (error) {
        await client.query('rollback');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export async function pendingCaptcha(
  provider: 'turnstile' | 'discord_image',
  extraSettings: Record<string, string> = {}
) {
  const prisma = getPrismaClient();
  const guildId = `guild-${randomUUID()}`;
  const userId = `user-${randomUUID()}`;
  const { verification } = await createCaptchaCase(prisma, guildId, userId, {
    captcha_mode: 'manual',
    captcha_method: provider,
    captcha_method_revision: 0,
    ...extraSettings,
  });
  const challenge = await new CaptchaChallengeRepository(prisma).create({
    verificationEventId: verification.id,
    serverId: guildId,
    userId,
    provider:
      provider === 'discord_image' ? CaptchaProvider.DISCORD_IMAGE : CaptchaProvider.TURNSTILE,
    methodRevision: 0,
    requestSource: CaptchaChallengeRequestSource.MODERATOR,
    passEffect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
    caseRevision: verification.case_revision,
    tokenHash: randomUUID(),
    expiresAt: new Date(Date.now() + 60_000),
    requestedBy: 'moderator',
  });
  const context: ActionContext = {
    guildId,
    requestId: randomUUID(),
    source: 'captcha',
    actor: { kind: 'user', userId },
  };
  const input: CaptchaBoundAttemptInput = {
    challengeId: challenge.id,
    generation: 1,
    idempotencyKey: `discord-image:${randomUUID()}`,
    provider,
  };
  return { prisma, guildId, userId, challenge, context, input };
}

export async function startAttempt(
  store: ReturnType<typeof createCaptchaCompletionStore>,
  f: Awaited<ReturnType<typeof pendingCaptcha>> & {
    imageIssuance: { keyVersion: string; answerDigest: string };
  },
  state: 'passed' | 'invalid' | 'provider_error' = 'passed'
): Promise<CaptchaCompletionInput> {
  const result = await store.beginAttempt(f.context, {
    ...f.input,
    idempotencyKey: `discord-image:${randomUUID()}`,
  });
  expect(result.state).toBe('ready');
  if (!result.attemptId) throw new Error('Attempt was not created');
  return {
    challengeId: f.challenge.id,
    generation: 1,
    ...(f.input.provider === 'discord_image'
      ? { provider: 'discord_image', imageIssuance: f.imageIssuance }
      : { provider: 'turnstile' }),
    attemptId: result.attemptId,
    validation: {
      state,
      success: state === 'provider_error' ? null : state === 'passed',
      action: null,
      hostname: null,
      errorCodes: [],
    },
  };
}
