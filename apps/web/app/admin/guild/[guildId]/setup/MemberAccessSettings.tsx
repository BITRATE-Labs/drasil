import { SettingsSection } from '@/components/setup/SettingsSection';
import {
  MANUAL_INTAKE_DEFAULT_ENABLED,
  MANUAL_INTAKE_DEFAULT_GRACE_PERIOD_SECONDS,
  MANUAL_INTAKE_MAX_GRACE_PERIOD_SECONDS,
  MANUAL_INTAKE_MIN_GRACE_PERIOD_SECONDS,
  ROLE_GATE_DEFAULT_ENABLED,
} from '@drasil/contracts';
import { type SetupDashboardContext } from '@/lib/setupDashboardService';
import {
  type ServerProps,
  formSettings,
  roleOptions,
  roleMultiOptions,
  channelMultiOptions,
} from './setupOptions';

export function MemberAccessSettings({ data }: { readonly data: SetupDashboardContext }) {
  const {
    roles,
    channels,
    dashboard: { server, guildId },
  } = data;
  return (
    <SettingsSection
      title="Member access"
      description="Role gates, quarantine, manual intake and restrictions"
    >
      <RoleSettings guildId={guildId} server={server} roles={roles} />
      <IntakeSettings server={server} roles={roles} />
      <RestrictionSettings guildId={guildId} server={server} channels={channels} />
    </SettingsSection>
  );
}

function RoleSettings({
  server,
  guildId,
  roles,
}: ServerProps & Pick<SetupDashboardContext, 'roles'> & { readonly guildId: string }) {
  const settings = formSettings(server);
  const roleGateEnabled = settings.role_gate_enabled ?? ROLE_GATE_DEFAULT_ENABLED;
  const honeypotRoleId = settings.honeypot_role_id ?? null;
  const memberAccessRoleId = settings.member_access_role_id ?? null;
  const honeypotRoleResponseMode = settings.honeypot_role_response_mode ?? 'restrict';
  const roleQuarantineMode = settings.role_quarantine_mode ?? 'off';
  const roleQuarantineExemptRoleIds = settings.role_quarantine_exempt_role_ids ?? [];
  const accountQuarantineEnabled = settings.account_quarantine_enabled ?? false;
  return (
    <>
      <div>
        <h2>Role Gate</h2>
        <p className="muted">
          Honeypot and member-access roles affect future verification and cleanup decisions.
        </p>
      </div>
      <div className="actions">
        <label>
          <input defaultChecked={roleGateEnabled} name="roleGateEnabled" type="checkbox" /> Enable
          role gate handling
        </label>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="honeypotRoleId">Honeypot role</label>
          <select id="honeypotRoleId" name="honeypotRoleId" defaultValue={honeypotRoleId ?? ''}>
            <option value="">No honeypot role</option>
            {roleOptions(roles, honeypotRoleId)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="memberAccessRoleId">Member access role</label>
          <select
            id="memberAccessRoleId"
            name="memberAccessRoleId"
            defaultValue={memberAccessRoleId ?? ''}
          >
            <option value="">No member access role</option>
            {roleOptions(roles, memberAccessRoleId)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="honeypotRoleResponseMode">Honeypot response</label>
          <select
            defaultValue={honeypotRoleResponseMode}
            id="honeypotRoleResponseMode"
            name="honeypotRoleResponseMode"
          >
            <option value="off">Off</option>
            <option value="record_only">Record only</option>
            <option value="notify_only">Notify only</option>
            <option value="restrict">Restrict pending review</option>
          </select>
        </div>
      </div>
      <div>
        <h2>Role Quarantine</h2>
        <p className="muted">
          Role quarantine removes non-exempt roles while a user is under case review and restores
          them when the case resolves.
        </p>
      </div>
      <div className="form-grid">
        <label className="checkbox-field">
          <input
            defaultChecked={accountQuarantineEnabled}
            name="accountQuarantineEnabled"
            type="checkbox"
          />
          <span>
            Enable compromised-account quarantine (manual action; keeps the user and recovery thread
            in the server)
          </span>
        </label>
        <div className="field">
          <label htmlFor="roleQuarantineMode">Quarantine mode</label>
          <select
            defaultValue={roleQuarantineMode}
            id="roleQuarantineMode"
            name="roleQuarantineMode"
          >
            <option value="off">Off</option>
            <option value="on">On</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="roleQuarantineExemptRoleIds">Exempt roles</label>
          <select
            defaultValue={roleQuarantineExemptRoleIds}
            id="roleQuarantineExemptRoleIds"
            multiple
            name="roleQuarantineExemptRoleIds"
            size={Math.min(Math.max(roles.length - 1, 3), 6)}
          >
            {roleMultiOptions(guildId, roles, roleQuarantineExemptRoleIds)}
          </select>
        </div>
      </div>
    </>
  );
}

function IntakeSettings({ server, roles }: ServerProps & Pick<SetupDashboardContext, 'roles'>) {
  const settings = formSettings(server);
  const manualIntakeEnabled = settings.manual_intake_enabled ?? MANUAL_INTAKE_DEFAULT_ENABLED;
  const manualIntakeRoleId = settings.manual_intake_role_id ?? null;
  const manualIntakeGracePeriodSeconds =
    settings.manual_intake_grace_period_seconds ?? MANUAL_INTAKE_DEFAULT_GRACE_PERIOD_SECONDS;
  return (
    <>
      <div>
        <h2>Manual Intake</h2>
        <p className="muted">
          A separate trigger role lets staff open moderation cases from role assignment.
        </p>
      </div>
      <div className="actions">
        <label>
          <input defaultChecked={manualIntakeEnabled} name="manualIntakeEnabled" type="checkbox" />{' '}
          Enable manual intake
        </label>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="manualIntakeRoleId">Manual intake trigger role</label>
          <select
            defaultValue={manualIntakeRoleId ?? ''}
            id="manualIntakeRoleId"
            name="manualIntakeRoleId"
          >
            <option value="">No manual intake role</option>
            {roleOptions(roles, manualIntakeRoleId)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="manualIntakeGracePeriodSeconds">Grace period seconds</label>
          <input
            defaultValue={manualIntakeGracePeriodSeconds}
            id="manualIntakeGracePeriodSeconds"
            max={MANUAL_INTAKE_MAX_GRACE_PERIOD_SECONDS}
            min={MANUAL_INTAKE_MIN_GRACE_PERIOD_SECONDS}
            name="manualIntakeGracePeriodSeconds"
            type="number"
          />
        </div>
      </div>
    </>
  );
}

function RestrictionSettings({
  server,
  guildId,
  channels,
}: ServerProps & Pick<SetupDashboardContext, 'channels'> & { readonly guildId: string }) {
  const settings = formSettings(server);
  const caseRoleLockdownAllowedChannelIds = settings.case_role_lockdown_allowed_channel_ids ?? [];
  const caseRoleLockdownAllowedCategoryIds = settings.case_role_lockdown_allowed_category_ids ?? [];
  return (
    <>
      <div>
        <h2>Restriction settings</h2>
        <p className="muted">
          Restricted members can access their own case thread and these read-only exception
          channels.
        </p>
        <a href={`/admin/guild/${guildId}/operations/restrictions`}>Review restriction setup</a>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="caseRoleLockdownAllowedChannelIds">Read-only exception channels</label>
          <select
            defaultValue={caseRoleLockdownAllowedChannelIds}
            id="caseRoleLockdownAllowedChannelIds"
            multiple
            name="caseRoleLockdownAllowedChannelIds"
            size={6}
          >
            {channelMultiOptions(channels, caseRoleLockdownAllowedChannelIds, 'channel')}
          </select>
        </div>
        {caseRoleLockdownAllowedCategoryIds.length > 0 && (
          <p className="muted">
            Existing category-derived exceptions are preserved:{' '}
            {caseRoleLockdownAllowedCategoryIds
              .map((id) => channels.find((c) => c.id === id)?.name ?? id)
              .join(', ')}
            . New exceptions must select individual channels.
          </p>
        )}
      </div>
    </>
  );
}
