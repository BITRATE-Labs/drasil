'use client';
import { DiscordText, PersonLink } from '@/components/members/Person';
import { Timestamp } from '@/components/workspace/Timestamp';
import {
  conversationReadResultSchema,
  type ConversationQuery,
  type ConversationReadResult,
  type ConversationSource,
} from '@/lib/conversationTypes';
import { mergeConversationWindow, type ConversationWindow } from '@/lib/conversationWindow';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import styles from './ChannelConversation.module.css';
export interface ChannelConversationProps {
  readonly source: ConversationSource;
  readonly onBackToSource: () => void;
  readonly loadPage?: (
    guildId: string,
    query: ConversationQuery,
    signal: AbortSignal
  ) => Promise<ConversationReadResult>;
}
async function loadPage(
  guildId: string,
  query: ConversationQuery,
  signal: AbortSignal
): Promise<ConversationReadResult> {
  const params = new URLSearchParams({
    recordKind: query.recordKind,
    recordId: query.recordId,
    sourceKey: query.sourceKey,
    page: query.page.kind,
  });
  if (query.page.kind !== 'around') params.set('cursor', query.page.cursor);
  const response = await fetch(
    `/api/admin/guild/${encodeURIComponent(guildId)}/conversation?${params}`,
    { cache: 'no-store', signal }
  );
  if (!response.ok)
    return {
      kind: 'unavailable',
      reason: response.status === 401 || response.status === 403 ? 'denied' : 'upstream',
    };
  return conversationReadResultSchema.parse(await response.json());
}
export function ChannelConversation(props: ChannelConversationProps) {
  return (
    <ConversationReader
      key={`${props.source.guildId}:${props.source.recordKind}:${props.source.recordId}:${props.source.sourceKey}:${props.source.channelId}:${props.source.messageId}`}
      {...props}
    />
  );
}
function pageRequest(
  kind: ConversationQuery['page']['kind'],
  window: ConversationWindow
): ConversationQuery['page'] | null {
  if (kind === 'around') return { kind };
  const cursor = kind === 'before' ? window.messages[0]?.id : window.messages.at(-1)?.id;
  return cursor ? { kind, cursor } : null;
}
function matchesConversation(
  source: ConversationSource,
  result: Exclude<ConversationReadResult, { kind: 'unavailable' }>
): boolean {
  return (
    result.source.guildId === source.guildId &&
    result.source.recordKind === source.recordKind &&
    result.source.recordId === source.recordId &&
    result.source.sourceKey === source.sourceKey &&
    result.source.channelId === source.channelId &&
    result.source.messageId === source.messageId &&
    result.messages.every((message) => message.channelId === source.channelId)
  );
}
function ConversationReader({
  source,
  onBackToSource,
  loadPage: read = loadPage,
}: ChannelConversationProps) {
  const [window, setWindow] = useState<ConversationWindow>({ messages: [], atLimit: false });
  const [status, setStatus] = useState<'loading' | 'ready' | 'denied' | 'missing' | 'upstream'>(
    'loading'
  );
  const [extent, setExtent] = useState({
    earlier: false,
    later: false,
    hasPages: false,
    sourcePresent: true,
    channelLabel: null as string | null,
    fetchedAt: null as string | null,
  });
  const list = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const active = useRef<AbortController | null>(null);
  const scroll = useRef<{ height: number; top: number } | null>(null);
  const initialScroll = useRef(false);
  const sourceMessage = useRef<HTMLElement | null>(null);
  async function page(kind: ConversationQuery['page']['kind']): Promise<void> {
    if (active.current || (kind !== 'around' && window.atLimit)) return;
    const controller = new AbortController();
    active.current = controller;
    setStatus('loading');
    const request = pageRequest(kind, window);
    if (!request) {
      active.current = null;
      setStatus('ready');
      return;
    }
    try {
      const result = conversationReadResultSchema.parse(
        await read(
          source.guildId,
          {
            recordKind: source.recordKind,
            recordId: source.recordId,
            sourceKey: source.sourceKey,
            page: request,
          },
          controller.signal
        )
      );
      if (controller.signal.aborted) return;
      if (result.kind === 'unavailable') {
        setStatus(result.reason);
        return;
      }
      if (!matchesConversation(source, result)) {
        setStatus('upstream');
        return;
      }
      if (kind === 'before' && list.current)
        scroll.current = { height: list.current.scrollHeight, top: list.current.scrollTop };
      initialScroll.current = kind === 'around';
      setWindow((current) =>
        mergeConversationWindow({
          current: current.messages,
          incoming: result.messages,
          direction: kind,
        })
      );
      setExtent((current) => ({
        // Keep the pager mounted after the final page so keyboard focus stays put.
        hasPages: current.hasPages || result.earlier || result.later,
        earlier: kind === 'after' ? current.earlier : result.earlier,
        later: kind === 'before' ? current.later : result.later,
        sourcePresent: kind === 'around' ? result.sourcePresent : current.sourcePresent,
        channelLabel: result.channelLabel,
        fetchedAt: result.fetchedAt,
      }));
      setStatus('ready');
    } catch {
      if (!controller.signal.aborted) setStatus('upstream');
    } finally {
      if (active.current === controller) active.current = null;
    }
  }
  useEffect(() => {
    void page('around');
    heading.current?.focus({ preventScroll: true });
    return () => {
      active.current?.abort();
      active.current = null;
    };
    // This reader is remounted for each selected source. Paging uses current state.
  }, []);
  useLayoutEffect(() => {
    if (scroll.current && list.current) {
      list.current.scrollTop =
        scroll.current.top + list.current.scrollHeight - scroll.current.height;
      scroll.current = null;
    }
    if (initialScroll.current && list.current && sourceMessage.current) {
      list.current.scrollTop +=
        sourceMessage.current.getBoundingClientRect().top -
        list.current.getBoundingClientRect().top;
      initialScroll.current = false;
    }
  }, [window]);
  const unavailable = {
    denied: 'You do not have access to this conversation.',
    missing: 'This conversation is no longer available.',
    upstream: 'Conversation could not be loaded. Try again.',
  };
  const canPage = !window.atLimit && status === 'ready';
  const canLoadEarlier = extent.earlier && canPage;
  const canLoadLater = extent.later && canPage;
  const renderExtent = () => (
    <div className={styles.extent} aria-live="polite">
      {extent.fetchedAt && (
        <p>
          {window.messages.length} {window.messages.length === 1 ? 'message' : 'messages'} loaded
          {window.messages.length > 1 &&
            window.messages[0].timestamp !== window.messages.at(-1)?.timestamp && (
              <>
                {' '}
                · <Timestamp value={window.messages[0].timestamp} /> to{' '}
                <Timestamp value={window.messages.at(-1)!.timestamp} />
              </>
            )}
        </p>
      )}
      {status === 'loading' ? (
        <p>Loading conversation…</p>
      ) : status !== 'ready' ? (
        <p role="status">{unavailable[status]}</p>
      ) : null}
      {!extent.sourcePresent ? <p>Source message is no longer available in this page.</p> : null}
      {window.atLimit ? (
        <p>Loading another page would exceed the 200-message limit. Continue in Discord.</p>
      ) : null}
    </div>
  );

  const renderPaging = () =>
    (extent.hasPages || status === 'upstream') && (
      <nav className={styles.paging} aria-label="Conversation pages">
        <button
          type="button"
          aria-disabled={!canLoadEarlier}
          onClick={() => {
            if (canLoadEarlier) void page('before');
          }}
        >
          Load earlier
        </button>
        <button
          type="button"
          aria-disabled={!canLoadLater}
          onClick={() => {
            if (canLoadLater) void page('after');
          }}
        >
          Load later
        </button>
        {status === 'upstream' ? (
          <button
            type="button"
            onClick={() => {
              heading.current?.focus({ preventScroll: true });
              void page('around');
            }}
          >
            Try again
          </button>
        ) : null}
      </nav>
    );

  return (
    <section className={styles.reader} aria-label="Channel conversation">
      <header className={styles.header}>
        <div>
          <h2 tabIndex={-1} ref={heading}>
            Conversation{extent.channelLabel ? ` · #${extent.channelLabel}` : ''}
          </h2>
          <p>
            Live channel messages
            {extent.fetchedAt && (
              <>
                {' '}
                · <Timestamp prefix="Fetched" value={extent.fetchedAt} compact />
              </>
            )}
          </p>
        </div>
        <div className={styles.links}>
          <button type="button" onClick={onBackToSource}>
            Back to source
          </button>
          <a href={source.url} target="_blank" rel="noreferrer">
            Continue in Discord<span className={styles.srOnly}> in a new tab</span>
          </a>
        </div>
      </header>
      {renderExtent()}
      {renderPaging()}
      <div className={styles.messages} ref={list} tabIndex={0} aria-label="Loaded messages">
        {window.messages.map((message) => (
          <article
            key={`${message.channelId}:${message.id}`}
            data-source={message.id === source.messageId}
            ref={message.id === source.messageId ? sourceMessage : undefined}
          >
            <header>
              <strong>
                <PersonLink
                  guildId={source.guildId}
                  userId={message.authorId}
                  label={message.authorLabel}
                />
              </strong>
              <Timestamp value={message.timestamp} />
              {message.id === source.messageId ? <span>Source message</span> : null}
            </header>
            <p className={styles.body}>
              <DiscordText text={message.content} guildId={source.guildId} />
            </p>
            {message.attachments.map((attachment) =>
              attachment.url && /^https?:\/\//.test(attachment.url) ? (
                <a key={attachment.id} href={attachment.url} target="_blank" rel="noreferrer">
                  {attachment.filename ?? 'Attachment'}
                  <span className={styles.srOnly}> in a new tab</span>
                </a>
              ) : (
                <span key={attachment.id}>{attachment.filename ?? 'Attachment'} · unavailable</span>
              )
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
