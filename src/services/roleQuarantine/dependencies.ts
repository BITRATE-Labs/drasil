import { IConfigService } from '../../config/ConfigService';
import { IRoleQuarantineSnapshotRepository } from '../../repositories/RoleQuarantineSnapshotRepository';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { ICaseRoleLockdownService } from '../CaseRoleLockdownService';
import type { RoleQuarantineService } from '../RoleQuarantineService';

export interface RoleQuarantineDependencies {
  readonly configService: IConfigService;
  readonly snapshotRepository: IRoleQuarantineSnapshotRepository;
  readonly verificationEventRepository?: IVerificationEventRepository;
  readonly caseRoleLockdownService?: ICaseRoleLockdownService;
  readonly actions: Pick<RoleQuarantineService, 'restoreMemberRoles'>;
}
