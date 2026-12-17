import { Client, TextChannel } from 'discord.js';
import { IConfigService } from '../../config/ConfigService';
import { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { NotificationPresentationBuilder } from '../NotificationPresentationBuilder';
import type { NotificationManager } from '../NotificationManager';

export interface NotificationDependencies {
  readonly client: Client;
  readonly configService: IConfigService;
  readonly detectionEventsRepository: IDetectionEventsRepository;
  readonly presentationBuilder: NotificationPresentationBuilder;
  readonly actions: Pick<NotificationManager, 'restoreVerificationChannelManagedPermissions'>;
  readonly getExistingNotificationChannel: (
    guildId: string,
    storedChannelId?: string | null
  ) => Promise<TextChannel | null>;
}
