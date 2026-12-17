import { SettingsSection } from '@/components/setup/SettingsSection';
import { randomUUID } from 'node:crypto';
import {
  queueCompleteSetupVerification,
  queueReportInstructionsRepair,
  queueReportInstructionsRepost,
} from './actions';
import { type SetupDashboardContext } from '@/lib/setupDashboardService';
import { channelOptions, formSettings, roleOptions } from './setupOptions';

function ChannelField({
  name,
  label,
  channels,
  selected,
  empty,
}: {
  readonly name: string;
  readonly label: string;
  readonly channels: SetupDashboardContext['channels'];
  readonly selected: string | null | undefined;
  readonly empty: string;
}) {
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <select id={name} name={name} defaultValue={selected ?? ''}>
        <option value="">{empty}</option>
        {channelOptions(channels, selected)}
      </select>
    </div>
  );
}

export function ChannelSettings({ data }: { readonly data: SetupDashboardContext }) {
  const {
    channels,
    roles,
    dashboard: { guildId, server },
  } = data;
  const settings = formSettings(server);
  const completeSetupVerificationAction = queueCompleteSetupVerification.bind(null, guildId);
  const repairReportInstructionsAction = queueReportInstructionsRepair.bind(null, guildId);
  const repostReportInstructionsAction = queueReportInstructionsRepost.bind(null, guildId);
  const moderationQueueChannelId = settings.moderation_queue_channel_id ?? null;
  return (
    <SettingsSection
      title="Channels and roles"
      description="Case role, admin alerts, live queue and report instructions"
    >
      <div className="form-grid">
        <div className="field">
          <label htmlFor="caseRoleId">Case role</label>
          <select id="caseRoleId" name="caseRoleId" defaultValue={server?.case_role_id ?? ''}>
            <option value="">Choose a role</option>
            {roleOptions(roles, server?.case_role_id)}
          </select>
        </div>
        <ChannelField
          name="adminChannelId"
          label="Admin alert channel"
          channels={channels}
          selected={server?.admin_channel_id}
          empty="Choose a channel"
        />
        <ChannelField
          name="verificationChannelId"
          label="Verification channel"
          channels={channels}
          selected={server?.verification_channel_id}
          empty="Choose a channel"
        />
        <ChannelField
          name="reportInstructionsChannelId"
          label="Report instructions channel"
          channels={channels}
          selected={settings.report_instructions_channel_id}
          empty="Use admin channel"
        />
        <ChannelField
          name="observedNotificationChannelId"
          label="Observed alert channel"
          channels={channels}
          selected={settings.observed_detection_notification_channel_id}
          empty="Use admin channel"
        />
        <ChannelField
          name="moderationQueueChannelId"
          label="Live queue channel"
          channels={channels}
          selected={moderationQueueChannelId}
          empty="Disabled"
        />
        <div className="field">
          <label htmlFor="adminNotificationRoleId">Admin notification role</label>
          <select
            id="adminNotificationRoleId"
            name="adminNotificationRoleId"
            defaultValue={server?.admin_notification_role_id ?? ''}
          >
            <option value="">No role ping</option>
            {roleOptions(roles, server?.admin_notification_role_id)}
          </select>
        </div>
      </div>
      <div className="actions">
        <button
          className="button secondary"
          formAction={completeSetupVerificationAction}
          type="submit"
        >
          Queue core setup repair
        </button>
        <button
          className="button secondary"
          formAction={repairReportInstructionsAction}
          type="submit"
        >
          Queue report button repair
        </button>
        <input
          type="hidden"
          name="reportInstructionsMessageId"
          value={settings.report_instructions_message_id ?? ''}
        />
        <input type="hidden" name="reportInstructionsSubmissionId" value={randomUUID()} />
        <input
          type="hidden"
          name="reportInstructionsExpectedChannelId"
          value={settings.report_instructions_channel_id ?? ''}
        />
        <button
          className="button secondary"
          formAction={repostReportInstructionsAction}
          type="submit"
        >
          Repost report button
        </button>
        <p className="muted">
          Core setup uses the selected case role and admin channel, creating the verification
          channel when none is selected. Report button repair only posts or updates report
          instructions, falling back to the admin alert channel. Repost places a fresh panel below
          newer channel instructions and removes the old panel.
        </p>
      </div>
    </SettingsSection>
  );
}
