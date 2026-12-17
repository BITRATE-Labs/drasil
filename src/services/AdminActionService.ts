import { formatAdminActionSummary } from '../utils/adminActionSummary';
import { injectable, inject } from 'inversify';
import { TYPES } from '../di/symbols';
import { IAdminActionRepository } from '../repositories/AdminActionRepository';
import { IUserRepository } from '../repositories/UserRepository';
import { IServerRepository } from '../repositories/ServerRepository';
import { AdminAction, AdminActionCreate } from '../repositories/types';

export interface IAdminActionService {
  recordAction(data: AdminActionCreate): Promise<AdminAction>;
  getActionsByAdmin(
    adminId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<AdminAction[]>;
  getActionsForUser(serverId: string, userId: string): Promise<AdminAction[]>;
  getActionsForVerificationEvent?(verificationEventId: string): Promise<AdminAction[]>;
  formatActionSummary(action: AdminAction): string;
}

/**
 * AdminActionService - Handles auditing of actions taken by admins
 */
@injectable()
export class AdminActionService implements IAdminActionService {
  constructor(
    @inject(TYPES.AdminActionRepository) private adminActionRepository: IAdminActionRepository,
    @inject(TYPES.UserRepository) private userRepository: IUserRepository,
    @inject(TYPES.ServerRepository) private serverRepository: IServerRepository
  ) {}

  async recordAction(data: AdminActionCreate): Promise<AdminAction> {
    // Ensure server and user exist
    const [server, user] = await Promise.all([
      data.server_id ? this.serverRepository.findById(data.server_id) : Promise.resolve(null),
      data.user_id ? this.userRepository.findById(data.user_id) : Promise.resolve(null),
    ]);

    if (data.server_id && !server) {
      throw new Error(`Server ${data.server_id} not found`);
    }
    if (data.user_id && !user) {
      throw new Error(`User ${data.user_id} not found`);
    }

    // Create the admin action
    return this.adminActionRepository.createAction(data);
  }

  async getActionsByAdmin(
    adminId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<AdminAction[]> {
    return this.adminActionRepository.findByAdmin(adminId, options);
  }

  async getActionsForUser(serverId: string, userId: string): Promise<AdminAction[]> {
    return this.adminActionRepository.findByUserAndServer(userId, serverId);
  }

  async getActionsForVerificationEvent(verificationEventId: string): Promise<AdminAction[]> {
    return this.adminActionRepository.findByVerificationEvent(verificationEventId);
  }

  formatActionSummary(action: AdminAction): string {
    return formatAdminActionSummary(action, 'summary');
  }
}
