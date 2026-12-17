import { IReportIntakePresentationService } from '../ReportIntakePresentationService';
import { IConfigService } from '../../config/ConfigService';
import { IReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import { IServerMemberRepository } from '../../repositories/ServerMemberRepository';
import { IServerRepository } from '../../repositories/ServerRepository';
import { IUserRepository } from '../../repositories/UserRepository';
import type { IThreadManager } from '../ThreadManager';
import { IReportCandidateService } from '../ReportCandidateService';
import { IModerationQueueService } from '../ModerationQueueService';
import type { ReportIntakeService } from '../ReportIntakeService';

export interface ReportIntakeDependencies {
  readonly reportIntakeRepository: IReportIntakeRepository;
  readonly serverRepository: IServerRepository;
  readonly userRepository: IUserRepository;
  readonly serverMemberRepository: IServerMemberRepository;
  readonly configService: IConfigService;
  readonly candidateService: IReportCandidateService;
  readonly threadManager: IThreadManager;
  readonly moderationQueueService?: IModerationQueueService;
  readonly reporterPresentation?: IReportIntakePresentationService;
  readonly actions: Pick<
    ReportIntakeService,
    'handleThreadMessageUpdate' | 'closeIntakeForThread' | 'refreshPresentation'
  >;
}
