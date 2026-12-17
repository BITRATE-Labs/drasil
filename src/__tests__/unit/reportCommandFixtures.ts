import { commandReplies } from './commandHandlerTestHarness';

export function configureReportButton(guild: unknown, targetChannel: unknown) {
  return {
    commandName: 'setupreportbutton',
    user: { id: 'admin-1' },
    guild,
    options: {
      getChannel: jest.fn().mockReturnValue(targetChannel),
      getBoolean: jest.fn().mockReturnValue(false),
    },
    ...commandReplies(),
  } as any;
}
