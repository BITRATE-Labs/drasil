import type { IAdminActionRepository } from '../../repositories/AdminActionRepository';
import type { IModerationOutcomeRepository } from '../../repositories/ModerationOutcomeRepository';
import {
  AdminAction,
  AdminActionCreate,
  ModerationOutcome,
  ModerationOutcomeCreate,
  ModerationOutcomeType,
} from '../../repositories/types';
import { toTimestamp } from './eventTimestamp';

export class InMemoryAdminActionRepository implements IAdminActionRepository {
  private actions: AdminAction[] = [];
  private idCounter = 0;

  private nextId(): string {
    this.idCounter += 1;
    return `act-${this.idCounter}`;
  }

  async findByUserAndServer(
    userId: string,
    serverId: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<AdminAction[]> {
    const filtered = this.actions
      .filter((action) => action.user_id === userId && action.server_id === serverId)
      .sort((a, b) => b.action_at.getTime() - a.action_at.getTime());
    const start = options.offset ?? 0;
    const end = options.limit ? start + options.limit : undefined;
    return filtered.slice(start, end).map((action) => ({ ...action }));
  }

  async findByAdmin(
    adminId: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<AdminAction[]> {
    const filtered = this.actions
      .filter((action) => action.admin_id === adminId)
      .sort((a, b) => b.action_at.getTime() - a.action_at.getTime());
    const start = options.offset ?? 0;
    const end = options.limit ? start + options.limit : undefined;
    return filtered.slice(start, end).map((action) => ({ ...action }));
  }

  async findByVerificationEvent(verificationEventId: string): Promise<AdminAction[]> {
    return this.actions
      .filter((action) => action.verification_event_id === verificationEventId)
      .sort((a, b) => b.action_at.getTime() - a.action_at.getTime())
      .map((action) => ({ ...action }));
  }

  async createAction(data: AdminActionCreate): Promise<AdminAction> {
    const action: AdminAction = {
      id: this.nextId(),
      server_id: data.server_id,
      user_id: data.user_id,
      admin_id: data.admin_id,
      verification_event_id: data.verification_event_id,
      detection_event_id: data.detection_event_id ?? null,
      action_type: data.action_type,
      action_at: new Date(),
      previous_status: data.previous_status,
      new_status: data.new_status,
      notes: data.notes ?? null,
      metadata: data.metadata ?? null,
    };
    this.actions.push(action);
    return { ...action };
  }

  async getActionHistory(userId: string, serverId: string): Promise<AdminAction[]> {
    return this.findByUserAndServer(userId, serverId, { limit: 100 });
  }
}

export class InMemoryModerationOutcomeRepository implements IModerationOutcomeRepository {
  private outcomes: ModerationOutcome[] = [];
  private idCounter = 0;

  private nextId(): string {
    this.idCounter += 1;
    return `out-${this.idCounter}`;
  }

  async createOutcome(data: ModerationOutcomeCreate): Promise<ModerationOutcome> {
    const outcome: ModerationOutcome = {
      id: this.nextId(),
      server_id: data.server_id,
      user_id: data.user_id,
      detection_event_id: data.detection_event_id ?? null,
      verification_event_id: data.verification_event_id ?? null,
      outcome_type: data.outcome_type,
      source: data.source,
      actor_id: data.actor_id ?? null,
      reason: data.reason ?? null,
      occurred_at: data.occurred_at ?? new Date(),
      created_at: new Date(),
      metadata: data.metadata ?? null,
    };
    this.outcomes.push(outcome);
    return { ...outcome };
  }

  async findByUserAndServer(
    userId: string,
    serverId: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<ModerationOutcome[]> {
    const filtered = this.outcomes
      .filter((outcome) => outcome.user_id === userId && outcome.server_id === serverId)
      .sort((a, b) => toTimestamp(b.occurred_at) - toTimestamp(a.occurred_at));
    const start = options.offset ?? 0;
    const end = options.limit ? start + options.limit : undefined;
    return filtered.slice(start, end).map((outcome) => ({ ...outcome }));
  }

  async findLatestByTypeForUserAndServer(
    userId: string,
    serverId: string,
    outcomeType: ModerationOutcomeType
  ): Promise<ModerationOutcome | null> {
    const outcome = [...this.outcomes]
      .sort((a, b) => toTimestamp(b.occurred_at) - toTimestamp(a.occurred_at))
      .find(
        (item) =>
          item.user_id === userId &&
          item.server_id === serverId &&
          item.outcome_type === outcomeType
      );

    return outcome ? { ...outcome } : null;
  }

  async findByVerificationEvent(verificationEventId: string): Promise<ModerationOutcome[]> {
    return this.outcomes
      .filter((outcome) => outcome.verification_event_id === verificationEventId)
      .sort((a, b) => toTimestamp(b.occurred_at) - toTimestamp(a.occurred_at))
      .map((outcome) => ({ ...outcome }));
  }
}
