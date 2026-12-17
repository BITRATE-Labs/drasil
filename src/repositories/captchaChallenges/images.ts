import { encodeQueuedAction } from '@drasil/application';
import { buildEnqueueStatement } from '@drasil/application/postgres';
import { Prisma } from '../../db/prisma';
import { getCaptchaSettings } from '../../utils/captchaSettings';
import type {
  CaptchaImageBinding,
  CaptchaImageMaterialInput,
  CaptchaImageMaterial,
} from './contracts';
import type { ChallengeDependencies } from './dependencies';

/** Lock the lifecycle and settings rows before reading or storing private material. */
async function lockImageBinding(
  transaction: Prisma.TransactionClient,
  binding: CaptchaImageBinding
): Promise<boolean> {
  // Match setup/completion writers: server -> case -> challenge. Separate statements
  // make the order explicit; each query observes the row after any lock wait.
  const servers = await transaction.$queryRaw<Array<{ settings: Prisma.JsonValue }>>`
      select settings from servers where guild_id = ${binding.serverId} for update
    `;
  if (!servers[0]) return false;
  const settings = getCaptchaSettings(servers[0].settings);
  if (
    settings.method !== 'discord_image' ||
    settings.mode === 'off' ||
    settings.methodRevision !== binding.methodRevision
  )
    return false;

  const cases = await transaction.$queryRaw<Array<{ id: string }>>`
      select id::text from verification_events
      where id = ${binding.verificationEventId}::uuid
        and server_id = ${binding.serverId} and user_id = ${binding.userId}
        and status = 'pending'::verification_status and case_kind = 'standard'::case_kind
      for update
    `;
  if (!cases[0]) return false;

  const challenges = await transaction.$queryRaw<Array<{ expires_at: Date }>>`
      select expires_at from captcha_challenges
      where id = ${binding.challengeId}::uuid
        and generation = ${binding.generation}
        and verification_event_id = ${binding.verificationEventId}::uuid
        and server_id = ${binding.serverId} and user_id = ${binding.userId}
        and case_revision_at_issue = ${binding.caseRevision}
        and method_revision = ${binding.methodRevision}
        and provider = 'discord_image'::captcha_provider
        and status = 'pending'::captcha_challenge_status
        and delivery_error_code is distinct from 'image_key_rotated'
      for update
    `;
  // Expiry can elapse while waiting even when the locked row itself is unchanged.
  return !!challenges[0] && challenges[0].expires_at.getTime() > Date.now();
}

export async function requestImageAssistance(
  deps: ChallengeDependencies,
  binding: CaptchaImageBinding
): Promise<boolean> {
  return deps.prisma.$transaction(async (transaction) => {
    if (!(await lockImageBinding(transaction, binding))) return false;
    const statement = buildEnqueueStatement(
      encodeQueuedAction(
        {
          guildId: binding.serverId,
          requestId: `${binding.challengeId}:${binding.generation}`,
          source: 'captcha',
          actor: { kind: 'system', purpose: 'captcha_attention' },
        },
        {
          kind: 'notify_captcha_attention',
          caseId: binding.verificationEventId,
          targetUserId: binding.userId,
          challengeId: binding.challengeId,
          generation: binding.generation,
          reason: 'member_assistance',
        }
      )
    );
    const receipts = await transaction.$queryRawUnsafe<Array<{ id: string }>>(
      statement.text,
      ...statement.values
    );
    if (!receipts[0]) throw new Error('Security-check assistance could not be queued.');
    return true;
  });
}

export async function isImageBindingEligible(
  deps: ChallengeDependencies,
  binding: CaptchaImageBinding
): Promise<boolean> {
  return deps.prisma.$transaction((transaction) => lockImageBinding(transaction, binding));
}

/** Rotation invalidates this generation until a moderator retries it. Never regenerate in place. */
export async function invalidateImageMaterial(
  deps: ChallengeDependencies,
  binding: CaptchaImageBinding,
  activeKeyVersion: string
): Promise<boolean> {
  return deps.prisma.$transaction(async (transaction) => {
    if (!(await lockImageBinding(transaction, binding))) return false;
    const material = await transaction.captcha_challenge_images.findUnique({
      where: {
        captcha_challenge_id_generation: {
          captcha_challenge_id: binding.challengeId,
          generation: binding.generation,
        },
      },
    });
    if (!material || material.key_version === activeKeyVersion) return false;
    await transaction.captcha_challenge_images.deleteMany({
      where: { captcha_challenge_id: binding.challengeId, generation: binding.generation },
    });
    await transaction.captcha_challenges.update({
      where: { id: binding.challengeId },
      data: {
        delivery_error_code: 'image_key_rotated',
        delivered_at: null,
        updated_at: new Date(),
      },
    });
    return true;
  });
}

export async function storeImageMaterial(
  deps: ChallengeDependencies,
  input: CaptchaImageMaterialInput
): Promise<boolean> {
  return deps.prisma.$transaction(async (transaction) => {
    if (!(await lockImageBinding(transaction, input))) return false;
    const stored = await transaction.captcha_challenge_images.createMany({
      data: {
        captcha_challenge_id: input.challengeId,
        generation: input.generation,
        png: new Uint8Array(input.png),
        answer_digest: new Uint8Array(input.answerDigest),
        key_version: input.keyVersion,
      },
      skipDuplicates: true,
    });
    return stored.count === 1;
  });
}

export async function findImageMaterial(
  deps: ChallengeDependencies,
  binding: CaptchaImageBinding
): Promise<CaptchaImageMaterial | null> {
  return deps.prisma.$transaction(async (transaction) => {
    if (!(await lockImageBinding(transaction, binding))) return null;
    return transaction.captcha_challenge_images.findUnique({
      where: {
        captcha_challenge_id_generation: {
          captcha_challenge_id: binding.challengeId,
          generation: binding.generation,
        },
      },
    });
  });
}

export async function deleteImageMaterial(
  deps: ChallengeDependencies,
  challengeId: string,
  generation: number
): Promise<void> {
  await deps.prisma.captcha_challenge_images.deleteMany({
    where: { captcha_challenge_id: challengeId, generation },
  });
}

/** Sweep only a bounded batch; concurrent lifecycle writers retain their row locks. */
export async function cleanupImageMaterial(
  deps: ChallengeDependencies,
  now: Date,
  limit: number
): Promise<number> {
  return deps.prisma.$executeRaw`
      with stale as (
        select image.captcha_challenge_id, image.generation
        from captcha_challenge_images as image
        join captcha_challenges as challenge on challenge.id = image.captcha_challenge_id
        where challenge.status <> 'pending'::captcha_challenge_status
          or challenge.expires_at <= ${now}
          or challenge.generation <> image.generation
        order by image.created_at, image.captcha_challenge_id, image.generation
        limit ${Math.max(1, Math.min(limit, 100))}
        for update of challenge, image skip locked
      )
      delete from captcha_challenge_images as image using stale
      where image.captcha_challenge_id = stale.captcha_challenge_id and image.generation = stale.generation
    `;
}
