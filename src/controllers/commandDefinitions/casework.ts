import { type SlashCommandSubcommandGroupBuilder, ChannelType } from 'discord.js';
import { MAX_CASE_RESPONDER_THREAD_MEMBER_CAP } from '../../utils/caseResponderSettings';
import {
  MAX_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  MIN_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  MAX_CASE_REVIEW_REMINDER_HOURS,
  MAX_CASE_REVIEW_VERY_STALE_DAYS,
  MIN_CASE_REVIEW_REMINDER_HOURS,
  MIN_CASE_REVIEW_VERY_STALE_DAYS,
} from '../../utils/caseReviewReminderSettings';
import {
  MAX_MANUAL_INTAKE_GRACE_PERIOD_SECONDS,
  MIN_MANUAL_INTAKE_GRACE_PERIOD_SECONDS,
} from '../../utils/manualIntakeSettings';
import {
  MAX_REPORT_AI_MAX_IMAGE_BYTES,
  MAX_REPORT_AI_MAX_IMAGES,
} from '../../utils/reportAiSettings';
import { MAX_VERIFICATION_AI_THREAD_ANALYSIS_MESSAGE_LIMIT } from '../../utils/verificationThreadAnalysisSettings';

export function configureCaseStaff(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('case-staff')
    .setDescription('Manage case responder staff routing')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View case responder role settings')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('add-role')
        .setDescription('Add a case responder role')
        .addRoleOption((option) =>
          option.setName('role').setDescription('Role to notify for cases').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('remove-role')
        .setDescription('Remove a case responder role')
        .addRoleOption((option) =>
          option
            .setName('role')
            .setDescription('Role to remove from case notifications')
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-routing')
        .setDescription('Set case responder routing mode')
        .addStringOption((option) =>
          option
            .setName('mode')
            .setDescription('off, ping_only, or ping_and_add_members')
            .setRequired(true)
            .addChoices(
              { name: 'Off', value: 'off' },
              { name: 'Ping only', value: 'ping_only' },
              { name: 'Ping and add members', value: 'ping_and_add_members' }
            )
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-member-cap')
        .setDescription('Set max staff members added to a private case thread')
        .addIntegerOption((option) =>
          option
            .setName('value')
            .setDescription('Max members to add per responder role')
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(MAX_CASE_RESPONDER_THREAD_MEMBER_CAP)
        )
    );
}

export function configureCaseReview(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('case-review')
    .setDescription('Manage case review and the shared admin reminder cadence')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View case review and reminder settings')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('enable').setDescription('Enable stale case review reminders')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('disable').setDescription('Disable stale case review reminders')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-stale-hours')
        .setDescription('Set how old a pending case must be before reminder')
        .addIntegerOption((option) =>
          option
            .setName('hours')
            .setDescription('Hours before a pending case is stale')
            .setRequired(true)
            .setMinValue(MIN_CASE_REVIEW_REMINDER_HOURS)
            .setMaxValue(MAX_CASE_REVIEW_REMINDER_HOURS)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-repeat-hours')
        .setDescription('Set minimum hours between admin reminder batches')
        .addIntegerOption((option) =>
          option
            .setName('hours')
            .setDescription('Hours between admin reminder batches')
            .setRequired(true)
            .setMinValue(MIN_CASE_REVIEW_REMINDER_HOURS)
            .setMaxValue(MAX_CASE_REVIEW_REMINDER_HOURS)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-very-stale-days')
        .setDescription('Set days before pending cases are very stale')
        .addIntegerOption((option) =>
          option
            .setName('days')
            .setDescription('Days before a pending case is very stale')
            .setRequired(true)
            .setMinValue(MIN_CASE_REVIEW_VERY_STALE_DAYS)
            .setMaxValue(MAX_CASE_REVIEW_VERY_STALE_DAYS)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('enable-auto-close').setDescription('Close inactive cases automatically')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('disable-auto-close')
        .setDescription('Stop closing inactive cases automatically')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-auto-close-days')
        .setDescription('Set days without activity before a case closes')
        .addIntegerOption((option) =>
          option
            .setName('days')
            .setDescription('Days without activity before a case closes')
            .setRequired(true)
            .setMinValue(MIN_CASE_AUTO_DISMISS_INACTIVITY_DAYS)
            .setMaxValue(MAX_CASE_AUTO_DISMISS_INACTIVITY_DAYS)
        )
    );
}

export function configureCaseQueue(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('case-queue')
    .setDescription('Manage the live moderation queue channel')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View live moderation queue settings')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-channel')
        .setDescription('Set the live moderation queue channel')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Channel for pending cases and live attention reminders')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('clear-channel').setDescription('Disable and clear the live queue')
    );
}

export function configureManualIntake(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('manual-intake')
    .setDescription('Manage role-triggered manual case intake')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View manual intake role settings')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-role')
        .setDescription('Set and enable the manual intake trigger role')
        .addRoleOption((option) =>
          option
            .setName('role')
            .setDescription('Existing non-case role that opens a case when assigned')
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('clear-role').setDescription('Disable and clear the trigger role')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('enable').setDescription('Enable manual intake role handling')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('disable').setDescription('Disable manual intake role handling')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-grace-period')
        .setDescription('Set delay before opening a case after role assignment')
        .addIntegerOption((option) =>
          option
            .setName('seconds')
            .setDescription('Seconds to wait so accidental assignments can be removed')
            .setRequired(true)
            .setMinValue(MIN_MANUAL_INTAKE_GRACE_PERIOD_SECONDS)
            .setMaxValue(MAX_MANUAL_INTAKE_GRACE_PERIOD_SECONDS)
        )
    );
}

export function configureReport(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('report')
    .setDescription('Manage user report settings')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View user report settings')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('reason-require').setDescription('Require a reason for user reports')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('reason-optional').setDescription('Allow user reports without a reason')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('external-reports')
        .setDescription('Set how reports from user-installed DMs/GDMs are handled')
        .addStringOption((option) =>
          option
            .setName('mode')
            .setDescription('off, notify_only, or open_case')
            .setRequired(true)
            .addChoices(
              { name: 'Off', value: 'off' },
              { name: 'Notify only', value: 'notify_only' },
              { name: 'Open case', value: 'open_case' }
            )
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('intake-confirmed-response')
        .setDescription('Set how confirmed report-intake evidence is handled')
        .addStringOption((option) =>
          option
            .setName('mode')
            .setDescription('observed_alert, open_case, or kick')
            .setRequired(true)
            .addChoices(
              { name: 'Observed alert', value: 'observed_alert' },
              { name: 'Open case', value: 'open_case' },
              { name: 'Kick high-confidence compromise', value: 'kick' }
            )
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('ai-view').setDescription('View AI report triage settings')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('ai-enable').setDescription('Enable AI report triage')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('ai-disable').setDescription('Disable AI report triage')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('ai-text-enable').setDescription('Analyze report/message text')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('ai-text-disable').setDescription('Do not analyze report text')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('ai-images-enable').setDescription('Analyze eligible image evidence')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('ai-images-disable').setDescription('Do not analyze image evidence')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('ai-set-max-action')
        .setDescription('Set the maximum AI report triage recommendation')
        .addStringOption((option) =>
          option
            .setName('action')
            .setDescription('off, hints, or open_case')
            .setRequired(true)
            .addChoices(
              { name: 'Off', value: 'off' },
              { name: 'Hints only', value: 'hints' },
              { name: 'Recommend open case', value: 'open_case' }
            )
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('ai-set-max-images')
        .setDescription('Set how many report images AI may analyze')
        .addIntegerOption((option) =>
          option
            .setName('value')
            .setDescription(`Number of images (0-${MAX_REPORT_AI_MAX_IMAGES})`)
            .setRequired(true)
            .setMinValue(0)
            .setMaxValue(MAX_REPORT_AI_MAX_IMAGES)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('ai-set-max-image-mb')
        .setDescription('Set max size per report image AI may analyze')
        .addIntegerOption((option) =>
          option
            .setName('value')
            .setDescription(
              `Megabytes per image (1-${MAX_REPORT_AI_MAX_IMAGE_BYTES / (1024 * 1024)})`
            )
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(MAX_REPORT_AI_MAX_IMAGE_BYTES / (1024 * 1024))
        )
    );
}

export function configureAnalytics(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('analytics')
    .setDescription('Manage Drasil product analytics sharing')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View product analytics sharing settings')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-level')
        .setDescription('Choose what this server shares with Drasil maintainers')
        .addStringOption((option) =>
          option
            .setName('level')
            .setDescription('off, anonymous, or full')
            .setRequired(true)
            .addChoices(
              { name: 'Off', value: 'off' },
              { name: 'Anonymous statistics', value: 'anonymous' },
              { name: 'Full statistics', value: 'full' }
            )
        )
    );
}

export function configureVerification(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('verification')
    .setDescription('Manage verification prompt and AI context settings')
    .addSubcommand((subcommand) =>
      subcommand.setName('prompt-view').setDescription('View the current verification prompt')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('prompt-set')
        .setDescription('Set a custom verification prompt template')
        .addStringOption((option) =>
          option
            .setName('template')
            .setDescription('Use {user_mention} and {server_name}. Use \\n for line breaks.')
            .setRequired(true)
            .setMaxLength(1500)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('prompt-reset')
        .setDescription('Reset verification prompt to the default template')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('context-view')
        .setDescription('View the current server context used for AI analysis')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('context-set')
        .setDescription('Set server context used for AI analysis')
        .addStringOption((option) =>
          option
            .setName('server-about')
            .setDescription('Short description of the server or community purpose')
            .setRequired(false)
            .setMaxLength(500)
        )
        .addStringOption((option) =>
          option
            .setName('verification-context')
            .setDescription('What legitimate members would typically know or mention')
            .setRequired(false)
            .setMaxLength(1000)
        )
        .addStringOption((option) =>
          option
            .setName('expected-topics')
            .setDescription('Expected topics, links, or keywords; separate with commas or \\n')
            .setRequired(false)
            .setMaxLength(1000)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('context-reset')
        .setDescription('Reset AI analysis server context to defaults')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('analysis-view')
        .setDescription('View verification thread AI analysis settings')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('analysis-enable')
        .setDescription('Enable AI analysis for flagged-user verification replies')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('analysis-disable')
        .setDescription('Disable AI analysis for verification replies')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('analysis-set-limit')
        .setDescription('Set how many flagged-user verification replies to analyze')
        .addIntegerOption((option) =>
          option
            .setName('value')
            .setDescription('Number of replies to analyze (1-10)')
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(MAX_VERIFICATION_AI_THREAD_ANALYSIS_MESSAGE_LIMIT)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('analysis-set-max-action')
        .setDescription('Set the maximum verification reply AI recommendation')
        .addStringOption((option) =>
          option
            .setName('action')
            .setDescription('off, hints, or case review')
            .setRequired(true)
            .addChoices(
              { name: 'Off', value: 'off' },
              { name: 'Hints only', value: 'hints' },
              { name: 'Recommend case review', value: 'open_case' }
            )
        )
    );
}
