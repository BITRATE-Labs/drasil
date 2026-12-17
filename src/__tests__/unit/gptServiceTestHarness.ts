import OpenAI from 'openai';
import { type UserProfileData } from '../../services/GPTService';

export function makeProfile(overrides?: Partial<UserProfileData>): UserProfileData {
  return {
    username: 'test-user',
    accountCreatedAt: new Date(Date.now() - 1000 * 60 * 60 * 24 * 30),
    joinedServerAt: new Date(Date.now() - 1000 * 60 * 60 * 24 * 5),
    recentMessages: [],
    ...overrides,
  };
}

export function observationProfile(): UserProfileData {
  return {
    username: 'synthetic',
    accountCreatedAt: new Date('2020-01-01'),
    joinedServerAt: new Date('2020-01-01'),
    recentMessages: ['hello'],
  };
}

export function buildOpenAiMock(outputParsed: unknown, usage?: Record<string, number>) {
  const parse = jest.fn().mockResolvedValue({
    output:
      outputParsed === null
        ? []
        : [
            {
              type: 'message',
              role: 'assistant',
              content: [
                { type: 'output_text', text: JSON.stringify(outputParsed), annotations: [] },
              ],
            },
          ],
    usage,
  });
  const openai = { responses: { create: parse } } as unknown as OpenAI;
  return { openai, parse };
}
