import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { CaseAttentionState, CaseKind, Server, VerificationStatus } from '../../repositories/types';
import {
  buildCaseAdminActionsCustomId,
  buildObservedAdminActionsCustomId,
} from '../../utils/adminActionCustomIds';
import { getCaseResponderSettings } from '../../utils/caseResponderSettings';
import { buildAdminCaseDetailUrl, buildAdminModerationInboxUrl } from '../../utils/publicWebLinks';
import type {
  AdminActionRowOptions,
  ObservedActionRowOptions,
  CaseMembershipState,
} from './contracts';

export function createActionRow(
  userId: string,
  options: AdminActionRowOptions = {}
): ActionRowBuilder<ButtonBuilder> {
  const buttons = [
    new ButtonBuilder()
      .setCustomId(buildCaseAdminActionsCustomId(userId, options.verificationEventId))
      .setLabel('Admin Actions')
      .setStyle(ButtonStyle.Primary),
  ];

  const webCaseUrl =
    options.guildId && options.verificationEventId
      ? buildAdminCaseDetailUrl(options.guildId, options.verificationEventId)
      : null;
  if (webCaseUrl) {
    buttons.push(createLinkButton('Web Case', webCaseUrl));
  }

  return new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
}

export function createAdminNotificationActionRows(
  userId: string,
  options: AdminActionRowOptions = {}
): ActionRowBuilder<ButtonBuilder>[] {
  const isPending =
    !options.verificationStatus || options.verificationStatus === VerificationStatus.PENDING;
  const primaryButtons = isPending
    ? createPendingCaseAdminButtons(
        userId,
        options.includeBanAction !== false,
        options.caseMembershipState ?? 'in_server',
        options.caseAttentionState === CaseAttentionState.PARKED,
        options.caseKind === CaseKind.COMPROMISED_ACCOUNT,
        options.verificationEventId
      )
    : [
        createCustomButton(`reopen_${userId}`, 'Reopen', ButtonStyle.Primary),
        createCustomButton(`history_${userId}`, 'History', ButtonStyle.Secondary),
        createCustomButton(
          buildCaseAdminActionsCustomId(userId, options.verificationEventId),
          'Other Actions',
          ButtonStyle.Secondary
        ),
      ];

  const rows = [new ActionRowBuilder<ButtonBuilder>().addComponents(...primaryButtons)];
  const webCaseUrl =
    options.guildId && options.verificationEventId
      ? buildAdminCaseDetailUrl(options.guildId, options.verificationEventId)
      : null;
  if (webCaseUrl) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(createLinkButton('Web Case', webCaseUrl))
    );
  }

  return rows;
}

export function createAutomaticResponseCloseRow(
  userId: string,
  detectionEventId: string
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    createCustomButton(
      `observed:dismiss:${userId}:${detectionEventId}`,
      'Close alert',
      ButtonStyle.Secondary
    )
  );
}

function observedRowsWithQueueLink(
  buttons: ButtonBuilder[],
  guildId?: string
): ActionRowBuilder<ButtonBuilder>[] {
  const webQueueUrl = guildId ? buildAdminModerationInboxUrl(guildId) : null;
  const rows = [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)];
  if (webQueueUrl) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        createLinkButton('Web Queue', webQueueUrl)
      )
    );
  }

  return rows;
}

export function createObservedActionRows(
  userId: string,
  detectionEventId: string,
  guildId?: string,
  options: ObservedActionRowOptions = {}
): ActionRowBuilder<ButtonBuilder>[] {
  if (options.actioned) {
    const buttons = [
      createCustomButton(
        buildObservedAdminActionsCustomId(userId, detectionEventId),
        'Other Actions',
        ButtonStyle.Secondary
      ),
    ];
    return observedRowsWithQueueLink(buttons, guildId);
  }

  const buttons = [
    createCustomButton(
      `observed:open:${userId}:${detectionEventId}`,
      'Open Case',
      ButtonStyle.Primary
    ),
  ];

  if (options.includeBanAction !== false) {
    buttons.push(
      createCustomButton(`observed:ban:${userId}:${detectionEventId}`, 'Ban...', ButtonStyle.Danger)
    );
  }

  buttons.push(
    createCustomButton(
      `observed:${options.kind === 'report' ? 'close_report' : 'dismiss'}:${userId}:${detectionEventId}`,
      options.closeResponse
        ? 'Close alert'
        : options.kind === 'report'
          ? 'Close Report'
          : 'Dismiss',
      ButtonStyle.Secondary
    ),
    createCustomButton(
      buildObservedAdminActionsCustomId(userId, detectionEventId),
      'Other Actions',
      ButtonStyle.Secondary
    )
  );

  return observedRowsWithQueueLink(buttons, guildId);
}

function createPendingCaseAdminButtons(
  userId: string,
  includeBanAction: boolean,
  caseMembershipState: CaseMembershipState,
  isParked: boolean,
  isCompromisedAccount: boolean,
  verificationEventId?: string
): ButtonBuilder[] {
  const left = !isParked && caseMembershipState === 'left_or_removed';
  const buttons = [
    left
      ? createCustomButton(`history_${userId}`, 'History', ButtonStyle.Secondary)
      : createCustomButton(`verify_${userId}`, 'Verify', ButtonStyle.Success),
  ];
  if (includeBanAction) {
    buttons.push(
      createCustomButton(`ban_${userId}`, left ? 'Ban by ID...' : 'Ban...', ButtonStyle.Danger)
    );
  }
  if (!isParked && !isCompromisedAccount) {
    buttons.push(createCustomButton(`close_${userId}`, 'Close', ButtonStyle.Secondary));
  }
  buttons.push(
    createCustomButton(
      buildCaseAdminActionsCustomId(userId, verificationEventId),
      'Other Actions',
      ButtonStyle.Secondary
    )
  );

  return buttons;
}

function createCustomButton(customId: string, label: string, style: ButtonStyle): ButtonBuilder {
  return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
}

function createLinkButton(label: string, url: string): ButtonBuilder {
  return new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);
}

export function createAdminAllowedMentions(roleIds?: string[] | string | null): {
  parse: [];
  roles: string[];
  users: [];
  repliedUser: false;
} {
  const roles = Array.isArray(roleIds)
    ? roleIds
    : typeof roleIds === 'string' && roleIds
      ? [roleIds]
      : [];

  return { parse: [], roles, users: [], repliedUser: false };
}

export function getCaseNotificationRoleIds(serverConfig: Server): string[] {
  const roleIds = new Set<string>();
  if (serverConfig.admin_notification_role_id) {
    roleIds.add(serverConfig.admin_notification_role_id);
  }

  const responderSettings = getCaseResponderSettings(serverConfig.settings);
  if (responderSettings.routingMode !== 'off') {
    responderSettings.roleIds.forEach((roleId) => roleIds.add(roleId));
  }

  return [...roleIds];
}

export function formatRoleMentions(roleIds: readonly string[]): string | undefined {
  return roleIds.length > 0 ? roleIds.map((roleId) => `<@&${roleId}>`).join(' ') : undefined;
}
