import { SettingsSection } from '@/components/setup/SettingsSection';
import { WelcomeCleanupFields } from '@/components/setup/WelcomeCleanupFields';
import { discordAvatarUrl, type DiscordUser } from '@/lib/discordApi';
import { searchWelcomeBots } from './actions';
import { type SetupDashboardContext } from '@/lib/setupDashboardService';
import { formSettings } from './setupOptions';

export function MessageCleanupSettings({
  data,
  welcomeBots,
  welcomeBotsUnavailable,
}: {
  readonly data: SetupDashboardContext;
  readonly welcomeBots: readonly DiscordUser[];
  readonly welcomeBotsUnavailable: boolean;
}) {
  const {
    channels,
    dashboard: { server, guildId },
  } = data;
  const settings = formSettings(server);
  const customWatchlistTerms = settings.message_deletion_watchlist_custom_terms ?? [];
  return (
    <SettingsSection
      title="Message cleanup"
      description="Welcome messages, deletion rules and custom terms"
    >
      <div>
        <WelcomeCleanupFields
          enabled={settings.welcome_cleanup_enabled ?? true}
          botId={settings.welcome_cleanup_bot_id ?? null}
          channelId={settings.welcome_cleanup_channel_id ?? null}
          bots={welcomeBots.map((bot) => ({
            id: bot.id,
            name: bot.global_name ?? bot.username,
            detail: `@${bot.username}`,
            avatarUrl:
              discordAvatarUrl(bot) ??
              `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(bot.id) >> 22n) % 6n)}.png`,
          }))}
          channels={channels
            .filter((channel) => [0, 5].includes(channel.type))
            .map((channel) => ({ id: channel.id, name: `#${channel.name}` }))}
          botsUnavailable={welcomeBotsUnavailable}
          searchBots={searchWelcomeBots.bind(null, guildId)}
        />
      </div>
      <div>
        <h2>Message Deletion</h2>
        <p className="muted">
          High-confidence watchlist deletion preserves moderator evidence, then removes the source
          message when Drasil has Manage Messages. Staff/admin posters are routed for review rather
          than automatically deleted.
        </p>
      </div>
      <div className="actions">
        <label>
          <input
            defaultChecked={settings.message_deletion_enabled ?? true}
            name="messageDeletionEnabled"
            type="checkbox"
          />{' '}
          Enable message deletion policy
        </label>
        <label>
          <input
            defaultChecked={settings.message_deletion_source_message_enabled ?? true}
            name="messageDeletionSourceMessageEnabled"
            type="checkbox"
          />{' '}
          Delete matched source messages
        </label>
        <label>
          <input
            defaultChecked={settings.message_deletion_watchlist_enabled ?? true}
            name="messageDeletionWatchlistEnabled"
            type="checkbox"
          />{' '}
          Enable high-confidence watchlist
        </label>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="messageDeletionWatchlistCustomTerms">
            Custom high-confidence watchlist terms
          </label>
          <textarea
            defaultValue={customWatchlistTerms.join('\n')}
            id="messageDeletionWatchlistCustomTerms"
            name="messageDeletionWatchlistCustomTerms"
            placeholder="one exact campaign/domain term per line"
            rows={4}
          />
          <p className="muted">
            Custom terms require a link or video before automatic deletion is considered. Global
            watchlist terms are managed centrally in the database, not in bot source code.
          </p>
        </div>
      </div>
    </SettingsSection>
  );
}
