import { type SlashCommandSubcommandGroupBuilder, ChannelType } from 'discord.js';

export function configureLockdown(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('lockdown')
    .setDescription('Audit or apply case-role quarantine channel overwrites')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View case-role lockdown settings')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('audit').setDescription('Preview case-role lockdown changes')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('apply')
        .setDescription('Apply missing case-role lockdown denies')
        .addBooleanOption((option) =>
          option
            .setName('unsync-allowed')
            .setDescription('Unsync allowed channels that are synced under denied categories')
            .setRequired(false)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('disable')
        .setDescription('Mark lockdown disabled without removing existing overwrites')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('allow-add')
        .setDescription('Exclude a channel or category from case-role lockdown')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Channel or category active-case users may still access')
            .addChannelTypes(
              ChannelType.GuildText,
              ChannelType.GuildAnnouncement,
              ChannelType.GuildCategory,
              ChannelType.GuildVoice,
              ChannelType.GuildStageVoice,
              ChannelType.GuildForum,
              ChannelType.GuildMedia
            )
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('allow-remove')
        .setDescription('Remove a channel or category from the lockdown allow-list')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Channel or category to remove from the allow-list')
            .addChannelTypes(
              ChannelType.GuildText,
              ChannelType.GuildAnnouncement,
              ChannelType.GuildCategory,
              ChannelType.GuildVoice,
              ChannelType.GuildStageVoice,
              ChannelType.GuildForum,
              ChannelType.GuildMedia
            )
            .setRequired(true)
        )
    );
}

export function configureRoleQuarantine(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('role-quarantine')
    .setDescription('Configure case-role quarantine')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View role quarantine settings')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-mode')
        .setDescription('Set role quarantine behavior for future cases')
        .addStringOption((option) =>
          option
            .setName('mode')
            .setDescription('Role quarantine mode')
            .setRequired(true)
            .addChoices({ name: 'Off', value: 'off' }, { name: 'On', value: 'on' })
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('exempt-add')
        .setDescription('Keep a role during role quarantine')
        .addRoleOption((option) =>
          option.setName('role').setDescription('Role to exempt').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('exempt-remove')
        .setDescription('Remove a role from the role quarantine exemption list')
        .addRoleOption((option) =>
          option.setName('role').setDescription('Role to stop exempting').setRequired(true)
        )
    );
}

export function configureRoleGate(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('role-gate')
    .setDescription('Configure honeypot and member access roles')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View role gate settings')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('enable').setDescription('Enable role gate handling')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('disable').setDescription('Disable role gate handling')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-honeypot-role')
        .setDescription('Set the honeypot role')
        .addRoleOption((option) =>
          option.setName('role').setDescription('Honeypot role').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('clear-honeypot-role').setDescription('Clear the honeypot role')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-member-access-role')
        .setDescription('Set the member access role')
        .addRoleOption((option) =>
          option.setName('role').setDescription('Member access role').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('clear-member-access-role').setDescription('Clear the member access role')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-honeypot-response')
        .setDescription('Set response when a member gains the honeypot role')
        .addStringOption((option) =>
          option
            .setName('mode')
            .setDescription('off, record_only, notify_only, or restrict')
            .setRequired(true)
            .addChoices(
              { name: 'Off', value: 'off' },
              { name: 'Record only', value: 'record_only' },
              { name: 'Notify only', value: 'notify_only' },
              { name: 'Restrict pending review', value: 'restrict' }
            )
        )
    );
}
