import type { ReportDependencies } from '@drasil/application';
import type { GuildMember, User } from 'discord.js';
import type { ReportCandidate } from '../../services/ReportCandidateService';
import type { ReportIntakeService } from '../../services/ReportIntakeService';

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

export function reportResolutionHandlers(
  service: Pick<ReportIntakeService, 'closeIntakeForThread' | 'markSubmitted'>,
  submittedById: string
): Pick<ReportDependencies['intakes'], 'reject' | 'close' | 'markSubmitted'> {
  return {
    reject: async () => {
      throw new Error('not used');
    },
    close: async (ctx, state, staff, command) => {
      if (state.threadId === null) throw new Error('Expected an existing report thread');
      return service.closeIntakeForThread({
        threadId: state.threadId,
        closedById: ctx.actor.kind === 'user' ? ctx.actor.userId : '',
        closedByStaff: staff,
        closeMode: command.closeMode,
        expectedEvidenceRevision: command.expectedEvidenceRevision,
        promptMessageId: command.promptMessageId,
      });
    },
    markSubmitted: async (_ctx, state) => {
      if (state.confirmedTargetUserId === null)
        throw new Error('Expected a confirmed report target');
      return service.markSubmitted({
        intakeId: state.id,
        targetUserId: state.confirmedTargetUserId,
        submittedById,
      });
    },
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
