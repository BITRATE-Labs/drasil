import { IReportIntakePresentationService } from '../ReportIntakePresentationService';
import { Client, Guild, ThreadChannel } from 'discord.js';
import { IConfigService } from '../../config/ConfigService';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { IUserRepository } from '../../repositories/UserRepository';
import { IServerRepository } from '../../repositories/ServerRepository';
import { IServerMemberRepository } from '../../repositories/ServerMemberRepository';
import { NotificationPresentationBuilder } from '../NotificationPresentationBuilder';
import type { VerificationSetupResult } from './contracts';

export interface ThreadDependencies {
  readonly client: Client;
  readonly configService: IConfigService;
  readonly verificationEventRepository: IVerificationEventRepository;
  readonly userRepository: IUserRepository;
  readonly serverRepository: IServerRepository;
  readonly serverMemberRepository: IServerMemberRepository;
  readonly verificationSetups: Map<string, Promise<VerificationSetupResult>>;
  readonly presentationBuilder: NotificationPresentationBuilder;
  readonly reporterPresentation?: IReportIntakePresentationService;
  readonly wait: (delayMs: number) => Promise<void>;
  readonly addCaseResponderMembers: (
    guild: Guild,
    thread: ThreadChannel,
    excludedUserIds: readonly string[]
  ) => Promise<{ addedUserIds: string[]; warnings: string[] }>;
}
