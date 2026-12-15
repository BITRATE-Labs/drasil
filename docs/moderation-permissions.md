# Moderation Permission Policy

Discord does not expose a `Manage Members` permission. Drasil uses Discord's
`ModerateMembers` permission for staff who can open cases, and reserves
`KickMembers` and `BanMembers` for destructive member actions.

## Staff-facing actions

| Surface                                               | User permission                    | Bot permission or config                                                                        | Notes                                                                                                                                                                      |
| ----------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Open Case` user context action                       | `ModerateMembers`                  | Case role requires `ManageRoles` and role hierarchy                                             | Opens the reason modal before applying the case role.                                                                                                                      |
| `Open Case` message context action                    | `ModerateMembers`                  | Case role requires `ManageRoles` and role hierarchy                                             | Preserves the selected message as case source evidence.                                                                                                                    |
| `/case open`                                          | `ModerateMembers`                  | Case role requires `ManageRoles` and role hierarchy                                             | Uses a confirmation button before opening the case.                                                                                                                        |
| `/case repair`                                        | `Administrator`                    | Thread and role permissions as needed                                                           | The slash command is visible to `ModerateMembers` because Discord scopes default permissions to the whole `/case` command; runtime checks keep this subcommand admin-only. |
| `/case refresh`                                       | `Administrator`                    | Admin notification access                                                                       | Runtime admin-only for stored case notification repair.                                                                                                                    |
| `/case intake-role`                                   | `Administrator`                    | Case role requires `ManageRoles` and role hierarchy                                             | Bulk case opening remains admin-only.                                                                                                                                      |
| `Ban User` user/message context action                | `BanMembers`                       | `moderator_ban_action_enabled`; bot needs `BanMembers`                                          | Submitting the reason form bans the selected account.                                                                                                                      |
| `Kick User` user/message context action               | `KickMembers`                      | `moderator_kick_action_enabled`; bot needs `KickMembers`                                        | Submitting the reason form kicks the selected member.                                                                                                                      |
| Case, report and observed ban buttons                 | `BanMembers`                       | `moderator_ban_action_enabled`; bot needs `BanMembers`                                          | Submitting the form bans the case subject or queues a ban for the reported or observed account.                                                                            |
| Case kick buttons                                     | `KickMembers`                      | `moderator_kick_action_enabled`; bot needs `KickMembers`                                        | Submitting the form kicks the member and resolves pending cases as kicked.                                                                                                 |
| Observed kick buttons                                 | `KickMembers`                      | `observed_action_kick_enabled`; bot needs `KickMembers`                                         | Submitting the form kicks the member from the observed alert.                                                                                                              |
| Case verify, close, repair, reopen, history           | `ManageGuild` or `ModerateMembers` | Varies by action                                                                                | Existing admin-action menu behavior.                                                                                                                                       |
| Observed open case, dismiss, false positive, history  | `ManageGuild` or `ModerateMembers` | Varies by action                                                                                | Existing observed-alert action behavior.                                                                                                                                   |
| `/ban`                                                | `BanMembers`                       | `moderator_ban_action_enabled`; bot needs `BanMembers`                                          | Pick a user to open the final reason form. A raw user ID requires a lookup, then one confirmation button. The account may never have joined.                               |
| `/audit`                                              | `ManageGuild`                      | None for read-only checks; repair actions depend on target                                      | Runtime also enforces `ManageGuild`.                                                                                                                                       |
| `/flaguser`                                           | `Administrator`                    | Case role requires `ManageRoles` and role hierarchy                                             | Legacy manual suspicious-user flow; not broadened in this audit.                                                                                                           |
| `/config`, `/setupverification`, `/setupreportbutton` | `Administrator`                    | Setup-specific permissions                                                                      | Server configuration stays admin-only.                                                                                                                                     |
| Close Report button in report intake threads          | Reporter or staff context          | Report-intake staff can be `ManageGuild`, `ModerateMembers`, or configured case responder roles | Re-checked per click by `ReportIntakeService.closeIntakeForThread`; role fallback is intentionally limited to report-intake thread moderation, not case opening.           |

## Reason policies

The form identifies the account, server and effect. Check these before submitting.
Closing it takes no action. For a picked user, `/ban` prefills any reason you supplied.
If the server requires a reason for `user-id`, supply it in the command.
Direct bans and kicks also resolve pending cases for that account in this server.
A message ban checks the author’s membership before opening the form. If Discord
confirms the author left, the form warns that the ban will use the account ID.
Reopening a case invalidates forms issued for that case before it reopened.

Each server controls whether a reason is required through these settings.

| Setting key                             | Applies to                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `admin_case_open_requires_reason`       | `Open Case` context actions, `/case open`, and executed role-intake case opens. |
| `moderator_ban_action_requires_reason`  | Native ban actions, case/observed ban buttons, and `/ban`.                      |
| `moderator_kick_action_requires_reason` | Native kick actions and case/observed kick buttons.                             |

## Product notes

- Native action command visibility is only a Discord-level hint. Every action
  still re-checks permissions at execution time.
- Case responder roles control who is notified or added to case/report review
  threads. They do not grant case-opening permission.
- For selected-message case opens, Drasil keeps the latest
  `source_channel_id`/`source_message_id` fields for existing renderers and also
  appends unique entries to `source_messages` for later evidence rendering.

## Restriction audit and selected repairs

Administrators and the server owner can use `/admin/guild/[guildId]/operations/restrictions`. The read-only audit assesses prospective setup and actual pending cases separately. Discord and MCP use the same durable audit, selected plan, receipts and status. Legacy apply calls without a selected plan cannot write.

Choose fixes, review their access effects, then approve explicitly. Select all includes optional hardening and current-member repairs, but grants no approval. Selection changes clear approval. Reviews expire ten minutes after the original audit observation. Apply rechecks authority, member identity and relevant permissions/settings. Changed or expired evidence requires fresh admission.

Drasil preserves protected staff roles. Member-specific overwrite corrections and recovery-thread migrations remain manual. Drasil does not elevate its own permissions. A batch stops on its first failure, lost precondition or uncertain outcome, without automatic retry or rollback. Read-back verification is separate from request completion. `verified` describes checked permissions and membership, never unread recovery-parent content. Missing evidence remains `unverified`; demonstrated access failures remain `incomplete`.
