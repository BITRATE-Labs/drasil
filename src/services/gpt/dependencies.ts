import OpenAI from 'openai';
import type { IConfigService } from '../../config/ConfigService';

export interface GPTDependencies {
  readonly openai: OpenAI;
  readonly configService?: IConfigService;
}
