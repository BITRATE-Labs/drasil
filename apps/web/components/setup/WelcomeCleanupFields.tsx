'use client';

import { useCallback, useEffect, useId, useState } from 'react';

export interface WelcomeSourceOption {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl?: string | null;
  readonly detail?: string;
}
function sourceOptions(
  options: readonly WelcomeSourceOption[],
  chosenOption: WelcomeSourceOption | undefined,
  loadedOptions: readonly WelcomeSourceOption[] | null,
  matches: readonly WelcomeSourceOption[] | undefined
) {
  return [
    ...new Map(
      [
        ...(chosenOption ? [chosenOption] : []),
        ...options,
        ...(loadedOptions ?? []),
        ...(matches ?? []),
      ].map((option) => [option.id, option])
    ).values(),
  ];
}

function SourcePicker({
  label,
  name,
  options,
  savedId,
  searchOptions,
}: {
  readonly label: string;
  readonly name: string;
  readonly options: readonly WelcomeSourceOption[];
  readonly savedId: string | null;
  readonly searchOptions?: (query: string) => Promise<readonly WelcomeSourceOption[]>;
}) {
  const id = useId();
  const [selected, setSelected] = useState(savedId ?? '');
  const [search, setSearch] = useState('');
  const [chosenOption, setChosenOption] = useState<WelcomeSourceOption>();
  const [result, setResult] = useState<{
    query: string;
    options: readonly WelcomeSourceOption[];
    failed: boolean;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const attachPicker = useCallback((details: HTMLDetailsElement | null) => {
    // The native disclosure can open before React attaches its toggle listener.
    if (details?.open) setOpen(true);
  }, []);
  const [loadedOptions, setLoadedOptions] = useState<readonly WelcomeSourceOption[] | null>(null);
  const query = search.trim();
  const currentResult = result?.query === query ? result : null;
  const needsLookup = Boolean(query || loadedOptions === null);
  const loading = Boolean(searchOptions && open && needsLookup && !currentResult);
  useEffect(() => {
    if (!searchOptions || !open || !needsLookup || currentResult) return;
    let active = true;
    const load = () => {
      searchOptions(query)
        .then((options) => {
          if (!active) return;
          if (query) setResult({ query, options, failed: false });
          else setLoadedOptions(options);
        })
        .catch(() => {
          if (active) setResult({ query, options: [], failed: true });
        });
    };
    const timer = query ? setTimeout(load, 300) : undefined;
    if (!query) load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, searchOptions, open, needsLookup, currentResult]);
  const available = sourceOptions(options, chosenOption, loadedOptions, currentResult?.options);
  const current = available.find((option) => option.id === selected);
  const filtered = available.filter((option) =>
    `${option.name} ${option.detail ?? ''}`.toLowerCase().includes(query.toLowerCase())
  );

  const renderSavedSource = () =>
    selected &&
    !current && (
      <details>
        <summary>Saved Discord ID</summary>
        <code>{selected}</code>
      </details>
    );

  const renderSearchHint = () =>
    searchOptions && !loading && !currentResult?.failed ? (
      <p className="muted">If a bot is missing, search by name.</p>
    ) : null;

  const renderSearchStatus = () =>
    searchOptions && (
      <div role="status" className="muted">
        {loading
          ? query
            ? 'Searching for bots…'
            : 'Loading welcome bots…'
          : currentResult?.failed
            ? 'Couldn’t load bots. Your selection is unchanged.'
            : null}
      </div>
    );

  const renderRetry = () =>
    currentResult?.failed && (
      <button type="button" onClick={() => setResult(null)}>
        Try again
      </button>
    );

  const renderChoices = () => (
    <div
      className="welcome-source-options"
      role="group"
      aria-busy={loading}
      aria-label={`${label} options`}
    >
      <button type="button" aria-pressed={!selected} onClick={() => setSelected('')}>
        None
      </button>
      {filtered.map((option) => (
        <button
          type="button"
          key={option.id}
          aria-pressed={selected === option.id}
          onClick={(event) => {
            setSelected(option.id);
            setChosenOption(option);
            setSearch('');
            event.currentTarget.closest('details')?.removeAttribute('open');
            event.currentTarget.closest('details')?.querySelector('summary')?.focus();
          }}
        >
          {option.avatarUrl ? <img src={option.avatarUrl} alt="" width={32} height={32} /> : null}
          <span>
            {option.name}
            {option.detail ? <small className="muted"> {option.detail}</small> : null}
          </span>
        </button>
      ))}
      {!loading && !currentResult?.failed && !filtered.length ? (
        <p className="muted" role="status">
          No matching {label.toLowerCase()} found.
        </p>
      ) : null}
    </div>
  );

  return (
    <div className="field">
      <label id={`${id}-label`}>{label}</label>
      <input type="hidden" name={name} value={selected} />
      <details
        className="welcome-source-picker"
        ref={attachPicker}
        suppressHydrationWarning
        onToggle={(event) => {
          if (event.target !== event.currentTarget) return;
          setOpen(event.currentTarget.open);
          if (event.currentTarget.open && currentResult?.failed) setResult(null);
        }}
      >
        <summary aria-labelledby={`${id}-label ${id}-value`}>
          <span id={`${id}-value`}>
            {current?.name ??
              (selected ? `Saved ${label.toLowerCase()}` : `Choose ${label.toLowerCase()}`)}
          </span>
        </summary>
        {renderSavedSource()}
        <label htmlFor={`${id}-search`}>Search {label.toLowerCase()}</label>
        <input
          id={`${id}-search`}
          type="search"
          placeholder={`Search ${label.toLowerCase()}...`}
          value={search}
          onChange={(event) => {
            const next = event.target.value;
            if (next.trim() !== query) setResult(null);
            setSearch(next);
          }}
        />
        {renderSearchHint()}
        {renderSearchStatus()}
        {renderRetry()}
        {renderChoices()}
      </details>
    </div>
  );
}
export function WelcomeCleanupFields({
  enabled,
  botId,
  channelId,
  bots,
  channels,
  botsUnavailable = false,
  searchBots,
}: {
  readonly enabled: boolean;
  readonly botId: string | null;
  readonly channelId: string | null;
  readonly bots: readonly WelcomeSourceOption[];
  readonly channels: readonly WelcomeSourceOption[];
  readonly botsUnavailable?: boolean;
  readonly searchBots?: (query: string) => Promise<readonly WelcomeSourceOption[]>;
}) {
  return (
    <section aria-labelledby="welcome-cleanup-title">
      <h2 id="welcome-cleanup-title">Welcome cleanup</h2>
      <p className="muted">
        Remove confirmed welcome messages when a member is banned. Choose the bot and channel to
        start collecting candidates. Messages from before setup are not included.
      </p>
      <label>
        <input type="checkbox" name="welcomeCleanupEnabled" defaultChecked={enabled} /> Delete
        welcome messages after bans
      </label>
      <div className="form-grid">
        <SourcePicker
          label="Welcome bot"
          name="welcomeCleanupBotId"
          options={bots}
          savedId={botId}
          searchOptions={searchBots}
        />
        <SourcePicker
          label="Welcome channel"
          name="welcomeCleanupChannelId"
          options={channels}
          savedId={channelId}
        />
      </div>
      {botsUnavailable ? (
        <p role="status">
          The bot list could not be loaded. Your saved selection is preserved. Reload to try again.
        </p>
      ) : null}
      {channelId && !channels.some((c) => c.id === channelId) ? (
        <p role="status">
          The saved welcome channel is unavailable in this server. Choose a current text channel.
        </p>
      ) : null}
      {botId && !botsUnavailable && !bots.some((b) => b.id === botId) ? (
        <p role="status">
          The saved welcome bot is unavailable in this server. Choose a current bot.
        </p>
      ) : null}
      <p className="muted">
        Drasil needs View Channel, Read Message History, and Manage Messages in the welcome channel.
        Uncertain matches are kept. Image-only cards are kept when member information is incomplete.
      </p>
    </section>
  );
}
