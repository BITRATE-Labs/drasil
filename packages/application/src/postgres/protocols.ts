import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../delegation/intents';
import {
  activateProtocol,
  compareProtocol,
  currentProtocol,
  draftProtocol,
  emptyProtocolState,
  protocolDraftSchema,
  protocolRehearsalSchema,
  protocolStateSchema,
  rehearseProtocol,
  resolveProtocolEdit,
  type ActiveProtocol,
  type ProtocolActor,
  type ProtocolChannel,
  type ProtocolDraft,
  type ProtocolEdit,
  type ProtocolEditRequest,
  type ProtocolEditResult,
  type ProtocolComparison,
  type ProtocolRule,
  type ProtocolState,
} from '../protocols';
import { protocolId } from '../protocols/model';
import { serverSettingsSchema, type ServerSettingsContract } from '../setup/settings';
import type { DelegationDatabase, DelegationQueryClient } from './delegation';

export interface ProtocolScope {
  readonly guildId: string;
  readonly caseId?: string;
}

export class ProtocolReviewError extends Error {
  constructor(readonly code: 'access_denied' | 'changed' | 'invalid' | 'setup_required') {
    super(code);
  }
}

function changed(): never {
  throw new ProtocolReviewError('changed');
}
function denied(): never {
  throw new ProtocolReviewError('access_denied');
}

/** A missing row means manual operation. Invalid or misbound data must never be executed. */
export async function loadPublishedProtocol(
  client: DelegationQueryClient,
  guildId: string
): Promise<ProtocolState> {
  const {
    rows: [row],
  } = await client.query('select revision, state from moderation_protocols where server_id=$1', [
    guildId,
  ]);
  if (!row) return emptyProtocolState(guildId);
  const state = protocolStateSchema.parse(row.state);
  if (state.guildId !== guildId || currentProtocol(state).revision !== row.revision) changed();
  return state;
}

export interface ProtocolSource {
  readonly scope: ProtocolScope;
  readonly settings: ServerSettingsContract;
  readonly caseRoleId: string | null;
  readonly adminChannelId: string | null;
  readonly verificationChannelId: string | null;
  readonly threadId: string | null;
  readonly digest: string;
}

/** Hash the case in Postgres. Notes, evidence, and target identity never leave this query. */
export async function loadProtocolSource(
  client: DelegationQueryClient,
  scope: ProtocolScope,
  lock = false
): Promise<ProtocolSource> {
  const {
    rows: [server],
  } = await client.query<{
    settings: unknown;
    case_role_id: string | null;
    admin_channel_id: string | null;
    verification_channel_id: string | null;
    digest: string;
  }>(
    `select settings, case_role_id, admin_channel_id, verification_channel_id,
            encode(sha256(convert_to(to_jsonb(s)::text,'UTF8')), 'hex') as digest
     from servers s where guild_id=$1 and is_active is true ${lock ? 'for update' : ''}`,
    [scope.guildId]
  );
  if (!server) denied();
  let linked: { thread_id: string; digest: string } | undefined;
  if (scope.caseId) {
    const result = await client.query<{ thread_id: string; digest: string }>(
      `select thread_id, encode(sha256(convert_to(to_jsonb(v)::text,'UTF8')), 'hex') as digest
       from verification_events v where server_id=$1 and id=$2 ${lock ? 'for share' : ''}`,
      [scope.guildId, scope.caseId]
    );
    linked = result.rows[0];
    if (!linked || !protocolId.safeParse(linked.thread_id).success) denied();
  }
  return {
    scope,
    settings: serverSettingsSchema.parse(server.settings ?? {}),
    caseRoleId: server.case_role_id,
    adminChannelId: server.admin_channel_id,
    verificationChannelId: server.verification_channel_id,
    threadId: linked?.thread_id ?? null,
    digest: canonicalDigest([server.digest, linked?.digest ?? null]),
  };
}

/** Resolve the case from a submitted suggestion, never from an administrator's URL alone. */
export async function loadProtocolSuggestionScope(
  client: DelegationQueryClient,
  scope: ProtocolScope,
  id: string
): Promise<ProtocolScope> {
  const {
    rows: [row],
  } = await client.query<{ case_id: string | null }>(
    `select case_id from moderation_protocol_proposals
       where server_id=$1 and id=$2 and not as_admin and rehearsal_id is not null`,
    [scope.guildId, id]
  );
  if (!row || (scope.caseId && row.case_id !== scope.caseId)) denied();
  return row.case_id ? { guildId: scope.guildId, caseId: row.case_id } : { guildId: scope.guildId };
}

interface Comparison {
  readonly kind: 'comparison';
  readonly draft: string;
  readonly comparison: ProtocolComparison;
}

interface Suggestion {
  readonly id: string;
  readonly authorId: string;
  readonly fromCase: boolean;
}

type Request = ProtocolEditRequest | Extract<ProtocolEdit, { kind: 'rollback' }>;
type Result = Exclude<ProtocolEditResult, { kind: 'edit' }> | Comparison;

interface ProposalRow extends Record<string, unknown> {
  readonly id: string;
  readonly reviewer_id: string;
  readonly as_admin: boolean;
  readonly draft: unknown;
  readonly review_digest: string;
  readonly rehearsal: unknown;
  readonly expected_revision: number;
}

class ProtocolReview {
  readonly current: ActiveProtocol;
  readonly scope: ProtocolScope;
  readonly admin: boolean;
  constructor(
    private readonly client: DelegationQueryClient,
    private readonly source: ProtocolSource,
    private readonly actor: ProtocolActor,
    private readonly state: ProtocolState
  ) {
    this.current = currentProtocol(state);
    this.scope = source.scope;
    this.admin = actor.authority === 'admin';
    if (actor.guildId !== this.scope.guildId || (!this.admin && actor.authority !== 'staff'))
      denied();
  }

  private channel(rule: ProtocolRule): ProtocolChannel | null {
    const id = rule.advertising?.channelId;
    return this.actor.channels.find((channel) => channel.id === id) ?? null;
  }

  history(): Pick<ProtocolState['history'][number], 'revision' | 'rule'>[] {
    return this.state.history
      .filter(({ rule }) => !rule.advertising || this.channel(rule))
      .map(({ revision, rule }) => ({ revision, rule }));
  }

  async suggestions(): Promise<Suggestion[]> {
    if (!this.admin) return [];
    const { rows } = await this.client.query<{
      id: string;
      reviewer_id: string;
      from_case: boolean;
    }>(
      `select id, reviewer_id, case_id is not null as from_case from moderation_protocol_proposals
       where server_id=$1 and expected_revision=$2 and not as_admin and rehearsal_id is not null
         and ($3::uuid is null or case_id=$3)
       order by created_at desc, id`,
      [this.scope.guildId, this.current.revision, this.scope.caseId ?? null]
    );
    return rows.map((row) => ({ id: row.id, authorId: row.reviewer_id, fromCase: row.from_case }));
  }

  private requiresTrapSetup(draft: ProtocolDraft): boolean {
    return draft.rule.trap !== 'manual' && draft.edit.kind !== 'manualAdvertising';
  }

  private comparison(draft: ProtocolDraft): ProtocolComparison {
    const comparison = compareProtocol(this.state, draft);
    const current = this.current.rule;
    const reverting =
      draft.edit.kind === 'rollback' &&
      (current.advertising || current.manualAdvertising) &&
      !draft.rule.advertising &&
      !draft.rule.manualAdvertising;
    const settings = this.source.settings;
    const mode =
      settings.message_detection_response_mode ?? settings.detection_response_mode ?? 'restrict';
    const consequences = {
      off: 'Automatic message checks are off.',
      record_only:
        'Drasil records flagged messages without notifying staff or restricting members.',
      notify_only: 'Flagged messages can notify staff without restricting members.',
      restrict: settings.message_detection_auto_kick_enabled
        ? 'A promotion alone can automatically restrict the member or kick them when the configured thresholds are met.'
        : 'A promotion alone can automatically restrict the member and open a case when the configured threshold is met.',
    };
    return {
      ...comparison,
      requiresTrapSetup: this.requiresTrapSetup(draft),
      ...(reverting
        ? {
            advertisingNotice:
              'This rollback restores the server’s message settings. ' + consequences[mode],
          }
        : {}),
    };
  }

  // Include the displayed names as well as IDs, both rules, and the exact examples shown.
  private digest(draft: ProtocolDraft): string {
    return canonicalDigest([
      this.source.digest,
      this.current,
      draft,
      this.comparison(draft),
      this.channel(this.current.rule),
      this.channel(draft.rule),
    ]);
  }

  private async save(draft: ProtocolDraft): Promise<Comparison> {
    const {
      rows: [row],
    } = await this.client.query<{ id: string }>(
      `insert into moderation_protocol_proposals
         (server_id,case_id,expected_revision,reviewer_id,as_admin,draft,review_digest)
       values ($1,$2,$3,$4,$5,$6::jsonb,$7) returning id`,
      [
        this.scope.guildId,
        this.scope.caseId ?? null,
        this.current.revision,
        this.actor.userId,
        this.admin,
        JSON.stringify(draft),
        this.digest(draft),
      ]
    );
    return { kind: 'comparison', draft: row.id, comparison: this.comparison(draft) };
  }

  async compare(request: Request, expectedRevision: number): Promise<Result> {
    if (this.current.revision !== expectedRevision) changed();
    const resolution =
      'kind' in request
        ? { kind: 'edit' as const, edit: request }
        : resolveProtocolEdit(this.state, request, this.actor.channels);
    if (resolution.kind !== 'edit') return resolution;
    let draft: ProtocolDraft;
    try {
      draft = draftProtocol(this.state, resolution.edit, this.actor);
    } catch {
      throw new ProtocolReviewError('invalid');
    }
    return this.save(draft);
  }

  private verifiedDraft(row: ProposalRow): ProtocolDraft {
    const draft = protocolDraftSchema.parse(row.draft);
    if (
      row.expected_revision !== this.current.revision ||
      draft.expectedRevision !== this.current.revision ||
      draft.guildId !== this.scope.guildId ||
      (!row.as_admin && draft.authorId !== row.reviewer_id) ||
      row.review_digest !== this.digest(draft)
    )
      changed();

    return draft;
  }

  private async load(
    id: string,
    stage: 'draft' | 'suggestion' | 'rehearsal'
  ): Promise<{ row: ProposalRow; draft: ProtocolDraft }> {
    const suggestion = stage === 'suggestion';
    if (stage !== 'draft' && !this.admin) denied();
    const {
      rows: [row],
    } = await this.client.query<ProposalRow>(
      `select id,reviewer_id,as_admin,draft,review_digest,rehearsal,expected_revision
       from moderation_protocol_proposals
       where server_id=$1 and case_id is not distinct from $2::uuid
         and ${stage === 'rehearsal' ? 'rehearsal_id' : 'id'}=$3
       for update`,
      [this.scope.guildId, this.scope.caseId ?? null, id]
    );
    if (!row) changed();
    if (
      suggestion
        ? row.as_admin
        : row.reviewer_id !== this.actor.userId || row.as_admin !== this.admin
    )
      denied();

    const draft = this.verifiedDraft(row);

    if ((stage === 'draft') !== (row.rehearsal === null)) changed();
    return { row, draft };
  }

  async review(
    id: string,
    expectedRevision: number
  ): Promise<Comparison & { authorId: string; scope: ProtocolScope }> {
    if (expectedRevision !== this.current.revision) changed();
    const { row, draft } = await this.load(id, 'suggestion');
    const submission = protocolRehearsalSchema.parse(row.rehearsal);
    const replay = rehearseProtocol(this.state, draft, this.actor);
    if (canonicalDigest({ ...replay, rehearsedBy: draft.authorId }) !== canonicalDigest(submission))
      changed();
    // Reviewing a suggestion gives this administrator a fresh, private comparison. They
    // must rehearse it themselves. The original author and proposal never change.
    return { ...(await this.save(draft)), scope: this.scope, authorId: draft.authorId };
  }

  async rehearse(id: string): Promise<string> {
    const { draft } = await this.load(id, 'draft');
    const rehearsal = rehearseProtocol(this.state, draft, this.actor);
    const handle = randomUUID();
    const {
      rows: [saved],
    } = await this.client.query(
      `update moderation_protocol_proposals set rehearsal=$2::jsonb,rehearsal_id=$3
       where id=$1 and rehearsal_id is null returning id`,
      [id, JSON.stringify(rehearsal), handle]
    );
    if (!saved) changed();
    return handle;
  }

  async activate(id: string, expectedRevision: number): Promise<void> {
    if (this.current.revision !== expectedRevision) changed();
    const { row, draft } = await this.load(id, 'rehearsal');
    const rehearsal = protocolRehearsalSchema.parse(row.rehearsal);
    if (
      canonicalDigest(rehearsal) !==
      canonicalDigest(rehearseProtocol(this.state, draft, this.actor))
    )
      changed();
    if (!this.actor.trapReady && this.requiresTrapSetup(draft))
      throw new ProtocolReviewError('setup_required');
    const next = activateProtocol(this.state, rehearsal, this.actor, expectedRevision);
    const {
      rows: [published],
    } = await this.client.query(
      expectedRevision === 0
        ? `insert into moderation_protocols (server_id,revision,state)
             values($1,1,$2::jsonb) on conflict do nothing returning revision`
        : `update moderation_protocols set revision=revision+1,state=$2::jsonb,updated_at=now()
             where server_id=$1 and revision=$3 returning revision`,
      expectedRevision === 0
        ? [this.scope.guildId, JSON.stringify(next)]
        : [this.scope.guildId, JSON.stringify(next), expectedRevision]
    );
    if (!published) changed();
    // A successful publication consumes this handle alone. Other submissions retain
    // their original base revision and can never publish over a newer rule.
    await this.client.query(
      'delete from moderation_protocol_proposals where id=$1 and server_id=$2 returning id',
      [row.id, this.scope.guildId]
    );
  }
}

export type { ProtocolReview };

/** All external checks precede the transaction. Lock in setup order, recheck the
 * server and linked case, then bind every operation to the current revision. */
export async function withProtocolReview<T>(
  database: DelegationDatabase,
  source: ProtocolSource,
  actor: ProtocolActor,
  operation: (review: ProtocolReview) => Promise<T>
): Promise<T> {
  return database.transaction(async (client) => {
    const locked = await loadProtocolSource(client, source.scope, true);
    if (locked.digest !== source.digest) changed();
    const state = await loadPublishedProtocol(client, source.scope.guildId);
    return operation(new ProtocolReview(client, locked, actor, state));
  });
}
