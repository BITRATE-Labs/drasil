# Test Cases

## Manual regression checks

For a real-server walkthrough, use `docs/manual-qa.md`.

- Fresh install onboarding: installer receives one private embed with a guided-setup link; failed
  DMs do not produce a public server message.
- Guild selector readiness: uninstalled, incomplete, blocked, and ready servers show distinct live
  states and incomplete servers link to the onboarding wizard.
- Wizard completion: owner/Administrator can reuse or create the case role and verification channel,
  select notify-only or explicit restrict behavior, and observe durable queued/processing/completed
  status.
- Setup rollback: final validation or config-save failure removes newly created artifacts and
  restores existing verification-channel overwrites; unrelated overwrites survive successful sync.
- Incomplete setup safety: suspicious message/join detection is recorded but does not create a case,
  apply roles, notify, or kick until live readiness passes.
- Admin-channel privacy warning: a working channel that grants View Channel to `@everyone`, a
  specific member, or a role without moderator permissions remains ready. `/config validate` names
  every affected audience, and automatic notify or restrict behavior remains active.

- Suspicious message: user gets the case role, verification thread auto-created, admin notification sent.
- Additional suspicious message while pending: no new verification event; notification updated.
- New suspicious message after verification resolved: new verification event and new notification message.
- Suspicious join: same flow as suspicious message.
- Manual flag: creates a detection event with admin flag metadata and follows the same case flow.
- User report without an active case: creates a detection event with `USER_REPORT` and posts an observed alert with moderator actions.
- User report with an active case: records a new detection event and reuses the existing case.
- Manual flag while pending: records a new detection event but reuses the existing case.
- Repeated pending-case reports/flags link the new detection event to the reused case.
- User report after resolution: posts a new observed alert instead of reopening a case automatically.
- Manual flag after resolution: opens a new pending case.
- Verify button: case role removed, thread resolved, notification updated, admin action logged.
- Verify button with role gate: honeypot role is removed or kept removed from quarantine, member access role is added when configured, and confirmation/result copy names the roles.
- Ban button: member banned, verification status set to BANNED (if present), thread resolved, admin action logged.
- Reopen button: verification returns to PENDING, thread reopened, case role reapplied.
- Stale case digest: groups pending cases into fresh, stale, and very stale; very stale users remain pending for moderator review.
- Inactive case closing: a pending standard case with no activity for the configured days is
  warned in the daily reminder, then closed without action seven days after the delivered warning.
  The member regains access through the normal close-no-action cleanup, the record shows
  **Drasil inactivity policy**, and the daily report lists the case with its outcome. Excluded
  cases, a server without an admin channel, and cases with new activity after the warning stay
  open. See [Inactive case closing](workflow.md#inactive-case-closing).
- Rollout backlog exception: a case already overdue at the rollout cutoff closes without the
  seven-day wait, warned or not, and is recorded and reported with its exception. A case due one
  millisecond after the cutoff, a run at or after the expiry, a policy enabled or changed after the
  rollout, a disabled policy, new activity, and every excluded or in-flight case keep the normal
  behavior.
- User-facing support reminder: pings only the target user in their verification thread, not admins, and stops after the target replies or reaches the very-stale day threshold.
- Manual browser security check: a moderator can challenge a pending standard case, the exact user
  confirms their Discord account and completes Turnstile, `Security check completed.` appears, and
  the case remains pending as evidence only.
- Automatic suspicious-join security check: only a newly created suspicious-join case gets the
  link. With join-only verification enabled, an unchanged case resolves; mixed evidence or another
  pending case keeps the case role and leaves the case pending.
- Browser security check recovery: wrong Discord identity, invalid response, provider outage,
  expiry, exhaustion, delivery failure, and bypass never kick, ban, or release the user. Retry
  invalidates the old link. Turning the feature off makes pending links unavailable and cancels them.

## Automated tests (high-signal, easy to maintain)

- `SecurityActionService.handleSuspiciousMessage`
  - Creates `detection_event` if `detectionEventId` is missing.
  - Creates `verification_event` and applies the case role when none exists.
  - Creates a verification thread and upserts the admin notification.
- `SecurityActionService.handleSuspiciousMessage` with active verification
  - Does not create a new `verification_event` or thread.
  - Updates the admin notification only.
- `SecurityActionService.handleUserReport`
  - Creates `detection_event` with `detection_type = USER_REPORT` and reporter metadata.
  - Posts an observed alert when no active case exists.
  - Reuses an existing pending `verification_event` instead of creating a duplicate case.
  - Links repeated reports to the reused pending `verification_event`.
  - Posts a new observed alert after a previous case was resolved.
- `SecurityActionService.handleManualFlag`
  - Creates `detection_event` with admin flag metadata.
  - Reuses an existing pending `verification_event` instead of creating a duplicate case.
  - Links repeated manual flags to the reused pending `verification_event`.
- `UserModerationService.verifyUser`
  - Updates `verification_event` to VERIFIED with `resolved_by` and `resolved_at`.
  - Removes the case role and updates `server_member`.
  - Applies role-gate cleanup when configured.
  - Resolves thread, updates notification, records admin action.
- `UserModerationService.banUser`
  - Calls Discord ban and updates `server_member` to BANNED.
  - Updates `verification_event` and resolves thread when one exists.
- `CaseReviewReminderService`
  - Sends one grouped admin reminder batch per repeat window.
  - Combines case review and newly due long-pending membership-screening sections with
    one responder-role mention.
  - Sends a screening-only batch when no stale cases exist and keeps screening queue
    reconciliation running while notification delivery waits for the next window.
  - Keeps case-review and pending-screening enable flags independent.
  - Marks a membership-screening episode notified only after its batch is delivered.
  - Shows next user reminder timestamps using the same scheduling logic that sends reminders.
  - Moves user reminders to the end of the admin review window when they collide with a
    batch that includes case review.
  - Stops user reminders after target response or the very-stale reminder limit.
- Inactive case closing
  - Settings default to enabled and 30 days, honor an explicit off, clamp to 14 to 365 days and
    fall back to the default for non-integer values.
  - Activity sources reset the timer; automated reminders, housekeeping and system actors do not.
  - Closes only after a delivered warning plus seven full days. A policy toggle or day-count change
    restarts the warning, and no admin channel means no warning and no close.
  - Skips compromised-account, parked, not-yet-due scheduled, trap-check-hold and in-flight cases,
    and members with another open case that does not qualify.
  - Rechecks policy, revision and eligibility before claiming. One claim per case revision
    prevents duplicate closes across instances.
  - Records access restored, already unrestricted, departed, partial, failed or unknown. Failures
    are never retried and appear under **Needs staff review**.
  - The daily report lists every close since the last successful report, continues across
    messages and does not repeat entries already delivered after a failed send. A delivery
    that could not be marked is retried as a mark only; after a restart it is listed once
    more, labelled as a possible repeat, then never again.
  - Staff review: `staffReviewDataAdapter.integration.test.ts` covers the cohort, every skip
    reason, the closure's own audit records, write-time rechecks, repeat requests and that only
    the marker changes. `cases/staffReview.test.ts` and `mcp/tools/staffReview.test.ts` cover
    permissions, confirmation, the frozen selection and stale confirmation.
- `RoleGateService`
  - Supports honeypot-only, member-access-only, and combined role-gate setups.
  - Removes/keeps removed the honeypot role during verify and close-no-action.
  - Adds the member access role during verify and close-no-action when configured.
  - Reports role hierarchy, managed role, missing role, and same-role diagnostics.
- `EventHandler` honeypot role update
  - Routes newly assigned configured honeypot roles through the configured response mode.
  - Ignores disabled role gate, missing honeypot roles, bots, and unchanged role sets.
- `RoleQuarantineService`
  - Does not restore a configured honeypot role because role gate owns that role.
  - Removes newly gained removable roles while a case is active, including roles gained through onboarding or Channels & Roles.
  - Does not restore roles that were gained and removed after restriction started.
- `CaptchaChallengePolicy` and `CaptchaChallengeService`
  - Enforce off, moderator-only, and suspicious-join eligibility.
  - Keep moderator passes evidence-only and hold changed, mixed-evidence, or competing cases.
  - Maintain one challenge aggregate per case and advance generations on retry.
- CAPTCHA public flow and action worker
  - Bind opaque hashed links, Discord identity, Turnstile action, hostname, and `cdata` to one case
    generation.
  - Count user-invalid responses without counting provider failures.
  - Queue the pass atomically, accept only the dedicated system actor, and resolve only the exact
    eligible case with its expected evidence revision.

## Role gate

- Disabled role gate: role updates do not trigger honeypot handling and verify/close copy is unchanged.
- Honeypot only: gaining the configured honeypot role records/routes a honeypot detection; verify/close removes the role.
- Member access only: verify/close adds the configured member access role when permissions allow it.
- Honeypot plus member access: gaining honeypot routes the detection; verify/close removes honeypot and adds member access.
- Quarantined honeypot: verify/close does not restore the honeypot role from role quarantine.

## Full-stack smoke test (optional)

- Use a dedicated staging Discord server and bot token.
- Prefer the deterministic steps in `docs/manual-qa.md` over ad hoc message spam.
- Script a message that triggers suspicion, then verify and ban via interactions.
- Assert database state and notification updates.
- Run manually or nightly (not ideal for every PR due to external deps).

## CI gates (minimal set)

- `npm run build`
- `npm run test`
- `npm run format:check`
- `npm run lint`

## Staged report intake acceptance

Run `src/__tests__/integration/ReportIntakeStagedFlow.integration.test.ts` only against the guarded owned disposable Postgres target. It connects the real persisted intake, worker, extraction validation, directory resolution, handoff and application actions with mocked external transports. It covers global-name-only matches, multiple subjects, uncertain reading, evidence budgets, unavailable directory, persisted restart boundaries, acknowledgement, voluntary evidence and one submission-port dispatch after confirmation.

Run `node -r ts-node/register src/scripts/evaluateReportIntake.ts` to validate the synthetic PNG assets and labels with zero provider requests. Paid execution requires separate approval and `--execute-paid`. The tool never creates a Discord client or performs moderation.

See the [acceptance report and controlled rollout checklist](superpowers/reports/2026-11-03-staged-report-intake-acceptance.md) for actual results, live checks still pending, rollout/rollback steps and the known failed-submission recovery limitation. Local mocks are not live acceptance.

## Report thread cards

For staged report intake, verify with synthetic evidence in an isolated local dev bot:

- Opening instructions become progress; evidence produces no separate acknowledgment.
- First account confirmation appears below evidence and mentions only the reporter once.
- Later evidence invalidates old controls immediately, including old tokens on a reused message.
- Confirmation becomes the receipt; no extra public or private success messages, raw IDs, or receipt GUIDs.
- No match or rejection delivers staff review before displaying the moderator receipt.
- Definitely undispatched failures may retry the existing submission; unknown outcomes cannot.
- Closing first asks privately. Cancel preserves current status. A verified archive failure restores an unchanged draft; concurrent changes are never rolled back.
- Restart or deletion of a bot-owned card recovers without another mention. Permission failures and incomplete history never trigger replacement sends.
- Existing non-staged reports retain their multiple-candidate flow.

Live preview testing stops before submission or moderation unless separately authorized. Final receipts and dispatch failures can be exercised with repository fakes and an isolated test database.

### Automatic response outcomes

- Qualifying message and join detections still attempt configured restriction or eligible kick when general setup diagnostics report errors or cannot run. Explicit off/record-only/notify-only policy, thresholds, exemptions, and kick opt-ins retain their behavior.
- Reject unsafe role grants without applying the role. Preserve the durable case and show role failure. When the role succeeds and the thread fails, show the applied role separately from the failed thread, without claiming full isolation.
- Distinguish a rejected kick, uncertain kick, pending kick, and confirmed kick followed by bookkeeping or delivery failure. Response attention must offer no repeat kick. Reconciliation must not enforce again.
- With every Discord notification and queue link missing or inaccessible, retain one durable attention item and show its actual outcome in the web inbox and selected detail. Never route evidence to an arbitrary fallback destination.
- A reviewable case absorbs failure attention without a duplicate observed row. Terminal and parked case failures retain historical linkage and one detection-owned attention row. Do not reopen or unpark the case.
- Acknowledge validated response attention through the existing control. Confirm that staff acknowledgement preserves the kicked/failed/unknown outcome and unresolved failure details, including after reconciliation. Ordinary or malformed observed rows must not offer this control.
- Coalesced alert updates show changed failure details. Successful enforcement and notification continue through the existing successful path.

## Restriction wizard controlled acceptance

Status: pending separate authorization and execution. Automated tests establish implementation behavior only. Deployment establishes rollout only. A signed-in restricted-member session is required for live access proof. Keep server/account identities and screenshots with private operator evidence, never public issues or docs.

1. Read-only first: record the deployed revision, authenticated administrator, bot hierarchy, configured exceptions and audit coverage. Confirm the audit writes no roles/overwrites and requests no automatic permission elevation.
2. After explicit authorization for a synthetic case in a controlled server, sign in as the restricted member. Confirm own private case-thread read/reply access and denied excluded text, voice, forum/media and other case-thread access. Record Discord platform limits and unavailable checks separately.
3. Check every explicit read-only exception for reading and denied posting, replies, reactions and thread interactions as applicable. Inspect recovery-parent content manually under separate authorization. Metadata alone cannot certify its confidentiality.
4. Confirm protected staff roles remain intact. Record any resulting incomplete isolation. Test current-case role repair only after reviewing its exact role removals and restoration effects.
5. Resolve the synthetic case through the normal approved resolution flow and confirm eligible original roles restore, while newly acquired or protected/unsafe roles follow existing restoration rules.
6. In a controlled failure exercise, confirm a failed or uncertain effect stops later writes, receipts distinguish applied/failed/unknown, and setup/current-case outcomes remain separate. Remaining work requires a fresh audit and approval. No replay, automatic rollback, kick or ban is part of this checklist.

Automated coverage includes protected roles and effective permissions, incomplete coverage, stale selection and identity, worker/snapshot races, web/Discord/MCP admission, automatic result polling, idle expiry, keyboard controls and narrow light/dark layouts. See the approved [design acceptance criteria](superpowers/specs/2026-11-17-restriction-audit-wizard-design.md#acceptance-evidence).
