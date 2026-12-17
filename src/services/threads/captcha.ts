import type { ImageChallengeReference } from '../CaptchaImageService';
import { type ThreadChannel, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { VerificationEvent } from '../../repositories/types';
import { enforceDiscordMessageLimit } from '../../utils/verificationPromptTemplate';
import { getDiscordErrorCode } from '../../utils/discordErrors';
import type { ThreadDependencies } from './dependencies';

async function fetchCaptchaThread(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent
): Promise<ThreadChannel | null> {
  if (!verificationEvent.thread_id) return null;
  const channel = await deps.client.channels.fetch(verificationEvent.thread_id);
  return channel?.isThread() ? channel : null;
}

export async function sendCaptchaChallenge(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent,
  destination: string | ImageChallengeReference
): Promise<string | null> {
  try {
    const channel = await fetchCaptchaThread(deps, verificationEvent);
    if (!channel) return null;
    await channel.members.fetch(verificationEvent.user_id);
    if (channel.archived) {
      await channel.setArchived(false, 'Deliver CAPTCHA case challenge');
    }
    const button = new ButtonBuilder().setLabel('Open CAPTCHA');
    if (typeof destination === 'string') button.setStyle(ButtonStyle.Link).setURL(destination);
    else
      button
        .setStyle(ButtonStyle.Primary)
        .setCustomId(`captcha:image:open:${destination.challengeId}:${destination.generation}`);
    const message = await channel.send({
      content: 'Complete the CAPTCHA.',
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)],
    });
    return message.id;
  } catch (error) {
    const code = getDiscordErrorCode(error);
    console.warn(
      `Failed to deliver CAPTCHA challenge for case ${verificationEvent.id} (Discord code: ${String(code ?? 'unknown')}).`
    );
    return null;
  }
}

export async function retractCaptchaChallenge(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent,
  messageId: string
): Promise<boolean> {
  try {
    const channel = await fetchCaptchaThread(deps, verificationEvent);
    if (!channel) return false;
    const message = await channel.messages.fetch(messageId);
    await message.delete();
    return true;
  } catch (error) {
    const code = getDiscordErrorCode(error);
    console.warn(
      `Failed to retract stale CAPTCHA challenge for case ${verificationEvent.id} (Discord code: ${String(code ?? 'unknown')}).`
    );
    return false;
  }
}

export async function sendCaptchaStatus(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent,
  message: string
): Promise<boolean> {
  try {
    const channel = await fetchCaptchaThread(deps, verificationEvent);
    if (!channel) return false;
    if (channel.archived) {
      await channel.setArchived(false, 'Deliver CAPTCHA case status');
    }
    await channel.send({ content: enforceDiscordMessageLimit(message) });
    return true;
  } catch (error) {
    console.warn(`Failed to deliver CAPTCHA status for case ${verificationEvent.id}:`, error);
    return false;
  }
}
