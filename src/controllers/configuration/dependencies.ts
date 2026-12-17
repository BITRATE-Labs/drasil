import type { BotApplication } from '../../application/createBotApplication';
import { IConfigService } from '../../config/ConfigService';
import { IProductAnalyticsService } from '../../services/ProductAnalyticsService';

export interface ConfigurationDependencies {
  readonly configService: IConfigService;
  readonly productAnalyticsService: IProductAnalyticsService;
  readonly application?: BotApplication;
}
