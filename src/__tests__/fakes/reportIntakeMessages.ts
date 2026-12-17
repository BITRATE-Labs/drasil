import type { GuildMember, User } from 'discord.js';
import type { ReportCandidate } from '../../services/ReportCandidateService';

export const buildReporter = (): GuildMember =>
  ({
    id: 'reporter-1',
    joinedAt: new Date('2025-01-01T00:00:00.000Z'),
    guild: { id: 'guild-1' },
    user: {
      id: 'reporter-1',
      username: 'reporter',
      createdAt: new Date('2020-01-01T00:00:00.000Z'),
    } as User,
  }) as unknown as GuildMember;

export const buildPrompt = (id = 'prompt-1') => ({
  id,
  edit: jest.fn().mockResolvedValue(undefined),
});

export function reportThread() {
  return {
    id: 'thread-1',
    isThread: jest.fn().mockReturnValue(true),
    send: jest.fn().mockResolvedValue(buildPrompt()),
  };
}

export function reportMessageBody() {
  return {
    channel: reportThread(),
    author: { id: 'reporter-1', bot: false },
    attachments: {
      map: jest.fn((callback: any) => [
        callback({
          id: 'attachment-1',
          name: 'screenshot.png',
          url: 'https://cdn.discordapp.com/screenshot.png',
          proxyURL: 'https://media.discordapp.net/screenshot.png',
          contentType: 'image/png',
          size: 1234,
        }),
      ]),
    },
  };
}

export const candidateFromEvidence = (
  discordUserId: string,
  evidence: string
): ReportCandidate => ({
  candidateId: `guild-1:${discordUserId}`,
  discordUserId,
  serverId: 'guild-1',
  username: `target-${discordUserId}`,
  globalName: null,
  displayName: `Target ${discordUserId}`,
  nickname: null,
  avatarUrl: null,
  matchReasons: [evidence],
  confidence: 0.95,
  ambiguityNotes: [],
  platformBackedEvidence: [evidence],
  confirmationRequired: false,
});
