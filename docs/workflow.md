# Workflow Overview

This project uses direct orchestration (no internal EventBus). Controllers call
services, and services handle side effects in a single flow.

`verification_events` are Drasil's current local moderation cases. See
`docs/cases.md` for the product-language mapping between cases, detection
events, admin actions, and Discord surfaces.

For a visual overview of how entry points converge into reports, observed
detections, and cases, see `docs/moderation-flow.md`.

## Suspicious message or join

1. `EventHandler` receives a guild message or a new member join (DMs are ignored).
2. `EventHandler` loads the server's detection response mode.
3. `DetectionOrchestrator` returns a `DetectionResult` (with `detectionEventId`
   when available), unless the mode is `off`.
4. `EventHandler` applies the configured response mode:
   - `off`: skip automatic detection entirely.
   - `record_only`: persist suspicious detections only.
   - `notify_only`: persist suspicious detections and send/update an admin alert.
   - `restrict`: open a case by applying the configured case role, creating a
     user-facing thread, and notifying admins.
5. `SecurityActionService` handles case-based modes:
   - Ensures `server`, `user`, and `server_member` records exist.
   - Ensures a `detection_event` record exists (creates one if needed).
   - If an active case exists, links the detection event to that case and
     updates the admin notification.
   - Otherwise creates a `verification_event` case (PENDING), applies the case
     role, creates a verification thread, and upserts the admin notification.

## Case-bound security checks

CAPTCHA is an optional component of a normal pending case. It is unavailable for
compromised-account recovery. Administrators select exactly one method in Setup:
None, Discord image CAPTCHA, or Cloudflare Turnstile. Members cannot select a
method, and outages never substitute another method.

- None suppresses issuance and cancels pending checks without resolving cases.
  Existing settings without an explicit method map Off to None and active modes
  to Turnstile. Deployment does not change existing servers or enable the fleet.
- `captcha_mode=off` disables new checks and the bounded bot sweep cancels pending
  checks. `manual` permits moderator issuance. `suspicious_join` also issues when
  suspicious join detection opens a new case; later evidence on existing cases
  does not issue a check. Method selection and issuance preferences are separate.
- A moderator-requested pass is evidence only. Automatic join resolution requires
  `captcha_pass_action=verify_join_only`, automatic suspicious-join issuance,
  nonempty exclusively eligible join evidence, the unchanged pending standard
  case and revision, matching current method and revision, and no other pending
  case for the member. The moderation queue owns the final effects.
- Trap-role cases stay manual by default. A published rule can send one check
  when a matching role assignment opens a new restricted case. Checks must be
  enabled, the case thread and staff notice must exist, and the bot must still
  be able to manage the roles. Existing cases receive no automatic check.
- The send-only rule leaves a pass for staff. A separate restore rule permits
  release only after confirmed delivery and a clean first pass on the original
  challenge. Drasil checks the current rule, member, roles, case, method and
  evidence again at execution and locks the records for the final decision.
  Another pending case, an outstanding report, competing evidence or uncertain
  role work keeps the case with staff. A moderator retry is evidence only.
- For an eligible release, the role gate clears the trap role before Drasil
  removes the case role. It grants no access roles. One transaction verifies
  the case and membership and closes an exact trap-only quarantine with a
  recorded skip. If a receipt fails after that commit, Drasil retries the
  original case thread, staff notice and audit. A newer restriction goes to
  staff separately. The retry leaves later roles, snapshots and member history
  alone. If the commit fails, Drasil attempts to reapply the original
  restriction only while the case role and verification channel remain safe.
  A changed channel permission or an unconfirmed repair goes to staff.
- Failure, expiry, delivery failure, and bypass keep the case pending. No CAPTCHA
  outcome kicks or bans a member. Defaults remain 24 hours, five invalid
  submissions, and `evidence_only`; selecting a method does not enable resolution.

Image checks use a case-thread entry button. Only the bound member may open the
private persisted PNG or submit the Discord answer modal. Reopening reuses the
image, generation and remaining attempts. Matching trims surrounding whitespace
and ignores ASCII letter case only. Rendering, storage and delivery failures do
not consume answer attempts. Ask for help queues moderator attention without
resolving the case. Completion confirms the check; it does not promise release.

Turnstile uses an opaque browser link, a separate Discord `identify` OAuth session,
and server validation of hostname, action and challenge binding. Both methods
record passes and a system-only `apply_captcha_pass` request transactionally. The
bot queue owns roles, threads, notifications and audit effects. Every interaction
retains mandatory actor, server, case, generation and revision checks.

Changing methods cancels pending generations, removes usable image material, and
marks old controls stale. It neither issues replacements nor backfills cases.
A moderator can request a new check. Terminal/generation changes delete image
material in the lifecycle transaction; the bounded minute sweep also removes
expired material and cancels disabled or terminal-case pending checks. Discord may
cache old attachments, but their old generations cannot pass.

See [the rollout runbook](captcha-methods-rollout.md),
[approved methods design](superpowers/specs/2026-10-22-captcha-methods-design.md), and
[original lifecycle design](captcha-case-challenge-plan.md).

## Recent message context

Drasil persists short-lived message context for moderation inference by default.
Normal guild messages from non-bot users are stored in `message_contexts` as a
truncated `content_preview` plus lightweight derived features such as URL count,
mention count, attachment count, invite presence, and thread status. This store is
for moderation context, not analytics or model training.

Retention and bounds are intentionally tight:

- Message context expires after 30 days.
- At most 20 recent messages are retained per user per server.
- At most 50,000 message context rows are retained per server.
- Expired rows are pruned opportunistically during message handling.

When GPT profile analysis runs for a message, `EventHandler` reads recent context
from this persistent store instead of relying on process-local memory. If the store
is unavailable, Drasil continues without recent-message context rather than blocking
moderation flow.

## AI detection diagnostics

When `DetectionOrchestrator` asks GPT to classify profile/message context, the
OpenAI call must return structured JSON instead of a free-form label. The parsed
diagnostics include the model, prompt version, result, confidence, reason codes,
primary signal, short summary, token usage, and trace/span IDs when tracing is
available.

Suspicious `detection_events.metadata.gpt` stores only that safe diagnostic
record. It does not store the raw prompt, raw model response, or full Discord
message content beyond the existing detection trigger metadata. Admin embeds show
heuristic reasons separately from the AI analysis field so moderators can tell
whether a detection came from message content, account age, username/nickname,
server context, or mixed evidence.

## Observe-only notifications

When automatic detection is suspicious but the configured mode does not open a
case, `NotificationManager.upsertObservedDetectionNotification` can post a
distinct "Suspicious Activity Observed" embed. These notifications do not include
case action buttons because no `verification_event` exists yet.

Repeated observe-only detections for the same user update a recent observed
notification when one exists inside the configured notification window. Otherwise
Drasil sends a new alert and safely pings the configured admin notification role,
if one is set.

## Manual flag

1. Admin initiates a manual flag.
2. `SecurityActionService.handleManualFlag` creates a detection event with
   `detection_type = ADMIN_FLAG` and `metadata.type = "admin_flag"`, then follows
   the same case flow as above.

## Admin-opened case and role intake

Admin-opened cases and bulk role intake are explicit moderator/server workflows,
not GPT detections.

- `/case open` creates `detection_type = ADMIN_CASE` events and applies the
  configured case role before opening the user-facing case thread.
- `/case intake-role` creates `detection_type = ROLE_INTAKE` events with source
  role ID/name and batch metadata.
- Role-triggered manual intake consumes the configured trigger role after opening
  or updating a case. Role quarantine treats that trigger role as policy-managed,
  so it is not captured/restored and cannot loop a resolved verify or no-action
  case back into a fresh role-add case.
- Admin-facing reasons render Discord mentions for the moderator and, for role
  intake, the source role. Embed allowed-mentions remain disabled so these fields
  render clearly without causing extra pings.

## Role gate

Role gate is optional server configuration for onboarding patterns that use a
honeypot role, a member access role, or both.

- Honeypot role only: when a non-bot member newly receives the configured role,
  Drasil records a `HONEYPOT_ROLE` detection and applies the configured response:
  `off`, `record_only`, `notify_only`, or `restrict`.
- Member access role only: no suspicious role trigger exists. During verify or
  close-no-action, Drasil can add the configured member access role as part of
  the same confirmed moderator action.
- Both roles: honeypot assignment can trigger moderation. During verify or
  close-no-action, Drasil removes the honeypot role if it is currently present or
  was removed by role quarantine, and adds the member access role if needed.

Role gate cleanup is shown in the existing verify/close confirmation copy. It is
not a second follow-up prompt. [Inactive case closing](#inactive-case-closing)
applies the same close-no-action cleanup. When role quarantine restores roles, configured
honeypot roles are treated as policy-managed and are not restored.

When role quarantine is on, Drasil also enforces it while a case is active. If a
pending-case member gains a removable non-exempt role through onboarding,
Channels & Roles, or another assignment, Drasil removes that newly gained role
and records the active-case role update. These roles are not added to the
pre-restriction restore snapshot, so they are not restored when the case
resolves.

## Case threads and admin evidence

Case notifications are posted in the configured admin channel. Drasil then starts
an attached evidence thread from that admin notification message and stores it as
`verification_events.private_evidence_thread_id`. Because the evidence thread is
attached to the notification message, the embed is visible at the top of the thread
without duplicating/mirroring the embed contents.

Attached evidence threads are not Discord `PrivateThread`s. Their visibility follows
the admin notification channel and thread membership, so servers should keep the
admin notification channel restricted to staff allowed to see case evidence.

Responder routing follows `/config case-staff`:

- `off`: no case responder role routing.
- `ping_only`: the evidence-thread prompt pings configured admin/case roles.
- `ping_and_add_members`: configured case responder members are added when under
  the member cap, and admin/case roles are also mentioned in the prompt.

The user-facing verification thread, when present, remains separate in the
verification/quarantine channel and is linked prominently in the admin embed's
`Case Threads` field.

When a case evidence thread is created, Drasil also posts a bounded evidence
snapshot with profile asset metadata, exact image hashes when fetchable, concise
profile-image descriptions, stored message context, and recent detection history.
This snapshot is moderator evidence only and does not make automatic decisions.

## All servers inbox

From **Choose a server**, open **All servers inbox** (`/admin/inbox`). Drasil checks current
access to each installed server before showing any of its work. Servers you can no longer
manage disappear. If a server is unavailable, the inbox reports the gap and lets you retry.

The inbox ranks work within groups of up to 12 installed servers. Checks share an eight-second
deadline, including identity and directory reads. Use **Next servers** to continue from the
first unchecked server and **First servers** to start over. Opening a row and returning keeps
your place in the directory. If your server list changes, refresh from the first group.

**All servers inbox** → **Review next** → **Server inbox** → **All servers inbox**

- **Needs review** puts failed protection or delivery and quarantine breaches first, then
  replies and new evidence. Cases use the same priorities as the Discord digest. You can
  filter the list by server or open an individual row.
- **Waiting** includes scheduled reviews and cases that are not due yet. A failure or new
  evidence can bring a scheduled case back early.
- **Skip for now** moves the first item to the end of the current view. It leaves case
  ownership, reminders and deadlines unchanged. For a shared deferral, use **Review in 24 hours**
  in Discord when offered.
- Opening a row checks server access again. Inspect evidence and confirm decisions in that
  server's inbox. After the result arrives, use **All servers inbox** to reload the queue.
  A queued request alone does not resolve a case.

## Daily moderation reminders

`CaseReviewReminderService` runs every 15 minutes and uses a daily, opinionated
moderation workflow by default.

- One post goes to the admin channel per rolling reminder window when a decision
  or a screening notice is due. The first review and repeat interval default to
  24 hours. A queue of waiting cases alone sends no post or role ping.
- The digest lists up to three next steps. Failed protection or delivery comes first,
  then recent member replies and evidence, then due decisions. Waiting cases and older
  access reviews appear in the totals. The default age for an older review is three
  days. Reminders never resolve a case. Only the
  [inactive case policy](#inactive-case-closing) closes a case without a moderator.
- The digest warns about cases that the inactive case policy will close within seven days
  and lists every case it closed since the last successful report. See
  [Inactive case closing](#inactive-case-closing).
- Each new reply records its own review time without resetting the first reply
  that stopped member reminders. After the stale interval an unanswered reply
  stays due even if an unrelated update changes the case. Reopening starts a
  new review while preserving earlier messages and reminder history.
- **Review next** checks moderator permissions and current cases again. It opens
  the first actionable case privately. **Open queue** includes waiting cases.
  Finishing a case offers another review without applying a second action.
- For an overdue access decision, **Review in 24 hours** assigns you the next
  review at the displayed time. The case stays open, member access and reminder
  timing stay unchanged, and new evidence or failures still take priority.
  Staff can see the owner and deadline in the queue. At the deadline the case
  becomes due again, including in the next eligible digest.
- Long-pending screening members continue to synchronize with the moderation queue on
  every service tick. Their Discord notification waits for the next shared reminder
  window and is sent once per pending episode. Groups larger than three use a
  Discord queue link only after every current episode has a saved message there
  and every configured responder and notification role can read the channel and
  its history. If visibility is unknown the post lists each member without pinging them.
- Case review and pending-screening alerts retain independent enable settings. The
  case-review repeat interval supplies the shared admin reminder cadence even when the
  case-review section is disabled.
- User-facing support-thread reminders post only in the normal user-facing
  verification thread. They ping the target user, not admins.
- User reminders use fixed copy: `Ticket reminder: {elapsed} elapsed. {user_mention} See above.`
- User reminders run every 24 hours until the very-stale day threshold or until the
  target user responds. The first target-user reply is mirrored to admin evidence
  and sends a one-time admin-log notification so staff can respond quickly.
- User reminders do not post inside the one-hour admin review window after a batch that
  includes case review. If a reminder would collide with that window, it is moved to
  the end of the window. Screening-only posts do not start this review window.

## Inactive case closing

A pending standard case with no activity for the configured number of days is closed
automatically, the same as **Close Without Action**. Drasil never verifies or bans on
this path. The default is 30 days. Servers can choose 14 to 365 days or turn the policy
off with `/config case-review` or the web case review settings.

- **Activity** is the newest of: case creation, a linked detection or evidence, a member
  reply or staff message in the case thread, a human moderator case action, or a
  scheduled review time. Automated reminders, housekeeping and system actors do not
  count.
- **Warning first.** The daily moderation reminder warns staff seven days before a case
  closes. Drasil closes a case only after that warning was delivered and seven full days
  have passed. Cases already overdue when the policy starts therefore get seven days,
  apart from the one-time rollout backlog below.
  Turning the policy off and on, or changing the day count, starts a new warning, even
  when both changes land between two reminder runs or while the bot is offline. A
  server without an admin channel receives no warning, so nothing closes there.
- **Rollout backlog, one time.** Cases whose inactivity period had already ended when
  inactive case closing first rolled out (2026-12-23 19:29:33 UTC), counted with the
  server's own day setting, close without the seven-day wait, whether or not a warning
  has been delivered. The exception ends on 2026-12-30 19:29:33 UTC, and it applies only
  while the server's policy is the one first observed in the ten minutes before that
  rollout completed. A
  server that enables the policy or changes its day count later, and any case that
  becomes overdue later, gets the normal warning. New activity removes a case from the
  backlog. A server where Drasil cannot view and post in the admin channel is skipped, as
  staff could not be told. Every other rule on this page still applies, including exclusions, the
  rechecks, the claim, the limit of 10 closures per server per run and the access
  check. No warning is invented: the closure record keeps the real warning time, or
  none, together with the exception `rollout_backlog`. The admin action stores
  `warning_exception`, the case notes add **Already overdue when automatic closing
  began, so the 7-day warning period was not applied.**, and the daily report marks the
  entry **Overdue backlog · 7-day warning period not applied**.
- **Excluded:** compromised-account cases and quarantines, parked cases, scheduled reviews
  that are not due, trap-check holds, and cases with a claim or operation in flight
  (queued or processing action requests, message deletion jobs, report-ban enforcement,
  or an unexpired security check). If a member has several open cases, all of them
  must qualify.
- **Execution.** Before closing, Drasil checks the policy, the case revision and
  eligibility again and reads the member's current roles. If Discord cannot return the
  member, nothing is claimed and the case is checked again on the next run. Drasil then
  claims the case in the database. A claim is unique per case revision and activity
  period, so several bot instances cannot close it twice. The claim also fails if any
  staff message, member reply, moderator action or new evidence arrived after the case
  was selected, if the delivered warning changed, if moderation work was queued for the
  case, or if the policy was turned off or changed. A present member regains
  access through the normal case-role removal, [role gate](#role-gate) cleanup and role
  restoration. Drasil reads the member's roles again afterwards and checks for a role
  snapshot that is still active, then records one outcome: access restored, already
  unrestricted, departed, partial, failed or unknown. A role gate that could not run
  gives unknown, and a role gate configuration warning gives partial.
- **Record.** The case, admin action and outcome use the actor `drasil:stale-case`,
  shown as **Drasil inactivity policy**. The case notes read **Closed automatically after
  N days without activity.** Evidence and history are kept. Reopen works as usual, and a reopened
  case can close again later after new inactivity.
- **Failures are not retried.** Failed, partial and unknown outcomes are listed for staff
  under **Automatic closures need staff review** in the daily report. An attempt for the
  same case revision and activity period never runs again. Drasil only tries again after
  new activity, which needs a new warning, or after the case is reopened. An attempt that
  is still marked started after 60 minutes was interrupted. The next run records it as
  **Access not confirmed** and reports it once; it is not re-executed.
- **Staff review does not reopen.** An automatically closed case can be marked for staff
  review. The case stays closed and member access, roles, threads and reminders are unchanged.
  The server's web inbox lists marked cases under **Staff review**, with replies recorded
  before closing first, then recorded evidence, then the rest; a row without a label makes no
  claim about the member's activity. **Mark reviewed** records who reviewed the case and when,
  and removes it from the list. The marker and both timestamps stay on the case record.
  Reopen is a separate action and still restricts the member again.
- **Marking is requested explicitly.** Nothing is marked on deploy. An authorized MCP client
  runs `drasil_request_staff_review` for one server; see
  [Staff review request](dev/mcp.md#staff-review-request).

The daily report lists every automatically closed case since the last successful report,
even when nothing else is due. Warnings and closures have their own daily window, so a
report with only that content never delays a case-review or screening reminder. When a
review reminder is due, the inactivity content goes out with it. A report lists at most
30 new warnings, longest idle first; the rest follow in later reports and get their full
7 days from then. Each entry shows the member, a case link and the outcome,
with summary counts. Long reports continue across several messages, and each entry is
marked delivered only after the message that lists it is sent. If a later message fails,
delivered entries are not repeated. The remaining closures are resent on the next run in
a continuation message that contains only closures. Remaining warnings wait for the next
regular report, and their seven days start only once a warning is delivered.

Drasil records that it is about to send a closure before each message, and nothing is sent
if that record fails. If the message is delivered but cannot then be marked delivered, the
running bot retries the mark and does not send the entry again. If the bot restarts first,
the entry is listed one more time, labelled **May repeat an earlier report**, and never
after that, unless it needs staff review: those stay listed until they are marked
delivered. If the record before sending fails, the rest of the reminder is still sent and
the closures follow on a later run. A send that is known to have failed is not counted. Reports are scoped to one
server.

## Manual resolved-thread sweep

`/audit close-resolved-threads` is a manual repair command for Discord threads
that stayed open after a resolved case. It dry-runs by default and only archives
and locks resolved case/evidence threads when `execute: true` is explicitly used.
It does not post duplicate resolution messages.

## User report

1. A user submits the report modal.
2. `SecurityActionService.handleUserReport` creates a `detection_event` with
   `detection_type = USER_REPORT`.
3. If the reported user already has an active case in the server, Drasil links
   the report to that case and updates the case notification.
4. Otherwise Drasil posts or updates an observed alert with moderator action
   buttons. No verification event, case role, or thread is created until a
   moderator opens a case.

See `docs/report-ux-journeys.md` for the product-level user journeys and the
recommended future direction for report-only cases.

## Report intake thread

1. A reporter clicks the configured report instructions button.
2. Drasil opens a private report intake thread, records durable intake state, and
   posts a no-ping admin embed that the intake has started. This does not submit a
   user report yet.
3. Reporter thread messages are stored as intake evidence. Text, Discord message
   links, and eligible screenshot metadata are persisted; raw image bytes are not.
4. Platform-backed evidence such as mentions, Discord IDs, and valid message links
   can produce immediate candidate prompts. Screenshot/text extraction runs through
   the debounced report intake agent after the reporter pauses, using report AI
   image/text limits.
5. AI/VLM extraction is untrusted evidence only. Extracted IDs and links are
   validated through Discord before they become candidates; extracted names require
   reporter confirmation.
6. The reporter must answer the Yes/No target prompt before Drasil submits a
   report. `No` returns the intake to evidence collection.
7. Confirmed intake submissions create a normal `USER_REPORT` detection event.
   The default `report_intake_confirmed_response_mode` is `observed_alert`, which
   matches legacy reports. Servers can opt into `open_case` or `kick`, but
   escalation only happens when report AI recommendations and configured thresholds
   allow it. There is no auto-ban path.

## Admin verify or ban

1. `InteractionHandler` or `CommandHandler` calls `UserModerationService`.
2. Verify:
   - Update the case to VERIFIED with `resolved_by` and `resolved_at`.
   - Remove the case role and update `server_member`.
   - Apply role-gate cleanup when configured.
   - Resolve the verification thread and update the admin notification.
   - Record the admin action.
3. Ban:
   - Update the case to BANNED if one exists.
   - Ban the member in Discord.
   - Update `server_member`.
   - Resolve the thread, update the admin notification, and record the admin action.

## Reopen verification

1. `InteractionHandler` calls `SecurityActionService.reopenVerification`.
2. The event is set back to PENDING, the thread is reopened, the user is
   case role is reapplied, and the notification is updated.

## Failure handling (current)

We fail fast and let errors bubble up. There is no retry or compensation layer
yet. [Inactive case closing](#inactive-case-closing) records failed, partial and
unknown outcomes for staff instead of retrying. The most likely future hardening
points are:

- Case role assignment/removal
- Thread creation/reopen/resolve
- Notification upsert/logging
- Discord ban action

### Incomplete automatic responses

A qualifying automatic message or join detection attempts its configured response even when general setup diagnostics report errors. Explicit response modes, thresholds, exemptions, kick opt-ins, authorization, and operation-specific role safeguards still apply. Setup diagnostics remain available for repairs.

The existing moderation inbox records incomplete responses before Discord delivery. It shows the confirmed action separately from failed role, thread, bookkeeping, or notification steps. An applied case role does not prove full channel isolation. Missing Discord destinations or failed sends leave the durable inbox item available.

A reviewable pending case owns its failure evidence and one case mirror. A terminal or parked case retains its historical evidence and link, while the detection owns actionable response attention. Failure processing does not reopen historical cases or change a parked case's state. Reconciliation retains unresolved response attention and never replays a kick.

Confirmed, unknown, and pending kicks offer inspection and acknowledgement rather than repeat enforcement on the response row. Acknowledgement records staff awareness, preserves the actual outcome, and leaves unresolved failures visible. Use existing case repair and notification refresh actions for case-owned failures. New or changed failures require renewed attention.
