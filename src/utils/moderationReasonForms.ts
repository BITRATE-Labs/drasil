import { randomUUID } from 'node:crypto';
import { moderationReasonFormCopy } from '@drasil/application';
import {
  ModalBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type MessageContextMenuCommandInteraction,
  type ModalSubmitInteraction,
  type UserContextMenuCommandInteraction,
} from 'discord.js';

const FORM_PREFIX = 'moderation_final:';
const FORM_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_FORMS = 1024;
export const MODERATION_ACTION_REASON_FIELD_ID = 'moderation_action_reason';

export type ModeratorUserAction = 'ban' | 'kick';

export interface NativeModerationSource {
  readonly kind: 'native';
  readonly intent: 'slash_command' | 'native_action';
  readonly selectedMessage: { readonly channelId: string; readonly messageId: string } | null;
}

export type ObservedModerationSource =
  | {
      readonly kind: 'observed';
      readonly detectionEventId: string;
      readonly reportId: string | null;
    }
  | { readonly kind: 'report'; readonly detectionEventId: string; readonly reportId: string };

export interface ModerationBinding {
  readonly guildId: string;
  readonly targetUserId: string;
  readonly action: ModeratorUserAction;
  readonly source:
    | NativeModerationSource
    | { readonly kind: 'case'; readonly caseId: string; readonly revision: number }
    | ObservedModerationSource;
}

interface FormDetails {
  readonly guildName?: string;
  readonly targetName?: string;
  readonly departed?: boolean;
  readonly reasonRequired: boolean;
  readonly initialReason?: string;
}

interface PendingForm {
  readonly actorId: string;
  readonly expiresAt: number;
  readonly binding: ModerationBinding;
}

type FormOrigin =
  | ButtonInteraction
  | ChatInputCommandInteraction
  | MessageContextMenuCommandInteraction
  | UserContextMenuCommandInteraction;

// Old reason forms promised a separate confirmation. Route them only to the expired response.
export function isModerationReasonForm(customId: string): boolean {
  return [
    FORM_PREFIX,
    'moderation_action_reason:',
    'moderation_action_confirm:modal:',
    'verification:ban_modal:',
    'verification:kick_modal:',
    'observed:ban_modal:',
    'observed:kick_modal:',
    'report_ban:',
  ].some((prefix) => customId.startsWith(prefix));
}

// Keep Discord names on one line and prevent them from ending the inline code span.
function displayName(id: string, name?: string): string | null {
  const label = name?.replace(/[`\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim();
  return label && label !== id ? `\`${label}\`` : null;
}

// ID-based commands need to show the exact account the moderator entered.
export function moderationIdentity(id: string, name?: string): string {
  const label = displayName(id, name);
  return label ? `${label} (${id})` : id;
}

function buildReasonForm(
  customId: string,
  binding: ModerationBinding,
  details: FormDetails
): ModalBuilder {
  const copy = moderationReasonFormCopy({
    action: binding.action,
    source: binding.source.kind,
    reasonRequired: details.reasonRequired,
    departed: details.departed,
  });
  const account = displayName(binding.targetUserId, details.targetName);
  const server = displayName(binding.guildId, details.guildName);
  const ids = [
    account && `Account ID ${binding.targetUserId}`,
    server && `Server ID ${binding.guildId}`,
  ].filter(Boolean);
  const summary = [
    `**Account** ${account ?? binding.targetUserId} · **Server** ${server ?? binding.guildId}`,
    copy.effect,
  ];
  // A Discord modal has no disclosure control. Keep the IDs available as secondary text.
  if (ids.length) summary.push('-# ' + ids.join(' · '));
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(copy.title)
    .addTextDisplayComponents((text) => text.setContent(summary.join('\n')))
    .addLabelComponents((label) =>
      label.setLabel(copy.label).setTextInputComponent((input) => {
        input
          .setCustomId(MODERATION_ACTION_REASON_FIELD_ID)
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(details.reasonRequired)
          .setMaxLength(copy.maxLength);
        if (details.initialReason) input.setValue(details.initialReason);
        return input;
      })
    );
}

// One store per bot runtime. Discord sends no event when a moderator closes a form.
// Store only scope and identity. The audit reason comes from the submitted field.
export class ModerationReasonForms {
  private readonly pending = new Map<string, PendingForm>();

  public async show(
    origin: FormOrigin,
    binding: ModerationBinding,
    details: FormDetails
  ): Promise<void> {
    const now = Date.now();
    for (const [key, form] of this.pending) {
      if (form.expiresAt <= now) this.pending.delete(key);
    }
    if (this.pending.size >= MAX_PENDING_FORMS) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
    const customId = FORM_PREFIX + randomUUID();
    const modal = buildReasonForm(customId, binding, details);
    this.pending.set(customId, { actorId: origin.user.id, expiresAt: now + FORM_TTL_MS, binding });
    try {
      await origin.showModal(modal);
    } catch (error) {
      this.pending.delete(customId);
      throw error;
    }
  }

  public claim(interaction: ModalSubmitInteraction): ModerationBinding | null {
    const form = this.pending.get(interaction.customId);
    if (
      !form ||
      form.actorId !== interaction.user.id ||
      form.binding.guildId !== interaction.guildId
    )
      return null;
    // Claim synchronously before any permission or policy check can yield.
    this.pending.delete(interaction.customId);
    return form.expiresAt > Date.now() ? form.binding : null;
  }
}
