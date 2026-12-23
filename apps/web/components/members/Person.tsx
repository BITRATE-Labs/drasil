'use client';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  memberCardSchema,
  memberPath,
  memberPresenceText,
  parseMemberId,
  type MemberCard,
} from '@/lib/memberCard';
import { formatDetectionType, memberHeading } from '@/lib/casePresentation';
import { actorLabel } from '@/lib/recordLabel';
import { DiscordAvatar } from '@/components/DiscordAvatar';
import { IconAction } from '@/components/workspace/IconAction';
import { Timestamp } from '@/components/workspace/Timestamp';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { MemberId } from './MemberId';
import styles from './Person.module.css';

interface PersonContext {
  guildId: string;
  open: (id: string) => void;
}
const Context = createContext<PersonContext | null>(null);

export function People({ guildId, children }: { guildId: string; children: ReactNode }) {
  const [selected, select] = useState<string | null>(null);
  return (
    <Context.Provider value={{ guildId, open: select }}>
      {children}
      {selected && (
        <PersonPanel
          key={guildId + ':' + selected}
          guildId={guildId}
          userId={selected}
          onClose={() => select(null)}
        />
      )}
    </Context.Provider>
  );
}

export function PersonLink({
  guildId,
  userId,
  label,
  children,
}: {
  guildId?: string;
  userId: string;
  label?: string | null;
  children?: ReactNode;
}) {
  const context = useContext(Context);
  const server = guildId ?? context?.guildId;
  const name = memberHeading(label && !parseMemberId(label) ? label : actorLabel(userId), userId);
  const text = children ?? <bdi>{name}</bdi>;
  if (!server || !parseMemberId(userId) || !/^\d+$/.test(userId)) return text;
  const panel = context?.guildId === server;
  return (
    <a
      href={memberPath(server, userId)}
      className={styles.link}
      aria-haspopup={panel ? 'dialog' : undefined}
      onClick={(event) => {
        if (
          !panel ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        context.open(userId);
      }}
    >
      {text}
    </a>
  );
}

const mentionPattern = /(<@!?\d{17,20}>)/g;

interface MentionedMember {
  readonly id: string;
  readonly displayLabel: string;
}

export function DiscordQuote({
  text,
  guildId,
  member,
}: {
  text: string;
  guildId: string;
  member?: MentionedMember;
}) {
  return <DiscordText text={text} guildId={guildId} member={member} quote />;
}

// Only Discord user mentions are identities. Do not turn timestamps, channels or arbitrary numbers into people.
export function DiscordText({
  text,
  guildId,
  inlineOnly = false,
  quote = false,
  member,
}: {
  text: string;
  guildId?: string;
  inlineOnly?: boolean;
  quote?: boolean;
  member?: MentionedMember;
}) {
  const [revealed, reveal] = useState<string | null>(null);
  const mentions = text.match(mentionPattern);
  if (!mentions) return quote ? <blockquote dir="auto">{text}</blockquote> : text;
  const original = revealed === text;
  const ids = [...new Set(mentions.map((mention) => parseMemberId(mention)!))];
  const ambiguous = new Set(ids.map((id) => id.slice(-4))).size !== ids.length;
  const parts = text.split(mentionPattern).map((part, i) => {
    if (i % 2 === 0) return part;
    const id = parseMemberId(part)!;
    const label = ambiguous
      ? `Member ${ids.indexOf(id) + 1}`
      : id === member?.id
        ? memberHeading(member.displayLabel, id)
        : null;
    return inlineOnly ? (
      <bdi key={i}>{label ?? memberHeading(id, id)}</bdi>
    ) : (
      <PersonLink guildId={guildId} userId={id} key={i} label={label}>
        {original ? part : undefined}
      </PersonLink>
    );
  });
  if (inlineOnly) return <>{parts}</>;
  return (
    <>
      {quote ? (
        <blockquote
          dir="auto"
          onCopy={(event) => {
            const selection = window.getSelection();
            // Only replace a complete rendered quote. Leave partial and multi-block selections alone.
            if (
              !original &&
              selection?.rangeCount === 1 &&
              event.currentTarget.contains(selection.anchorNode) &&
              event.currentTarget.contains(selection.focusNode) &&
              selection.toString() === event.currentTarget.textContent
            ) {
              event.clipboardData.setData('text/plain', text);
              event.preventDefault();
            }
          }}
        >
          {parts}
        </blockquote>
      ) : (
        <span dir="auto">{parts}</span>
      )}{' '}
      <button
        type="button"
        className={styles.original}
        onClick={() => reveal(original ? null : text)}
      >
        {original ? 'Show member labels' : 'Show original text'}
      </button>
    </>
  );
}

export function ProfileBanner({
  src,
  guildId,
  userId,
}: {
  src: string | null;
  guildId: string;
  userId: string;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  if (!src || src === broken) return null;
  const match =
    /^https:\/\/cdn\.discordapp\.com\/(?:guilds\/(\d+)\/users\/(\d+)\/banners|banners\/(\d+))\/[\w-]{1,128}\.webp\?size=512$/.exec(
      src
    );
  if (!match || (match[2] ?? match[3]) !== userId || (match[1] && match[1] !== guildId))
    return null;
  return (
    <img
      className={styles.banner}
      src={src}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setBroken(src)}
    />
  );
}

export function PersonMatch({ query, guildId }: { query: string; guildId: string }) {
  const userId = parseMemberId(query);
  return userId ? (
    <div className={styles.match}>
      <PersonLink guildId={guildId} userId={userId}>
        <WorkspaceIcon name="person" size={16} /> View member ending in {userId.slice(-4)}{' '}
        <WorkspaceIcon name="chevron" size={14} />
      </PersonLink>
    </div>
  ) : null;
}

const profileUnavailable = 'Could not load this profile.';

function PersonPanel({
  guildId,
  userId,
  onClose,
}: {
  guildId: string;
  userId: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [person, setPerson] = useState<MemberCard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const result = await fetch('/api' + memberPath(guildId, userId), {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!result.ok) {
          setError(
            result.status === 404
              ? 'No member or activity found for this account on this server.'
              : result.status === 401 || result.status === 403
                ? 'You no longer have access to this server.'
                : profileUnavailable
          );
          return;
        }
        const card = memberCardSchema.parse(await result.json());
        if (card.guildId !== guildId || card.userId !== userId || card.identity.id !== userId)
          throw new Error('Profile mismatch');
        if (!controller.signal.aborted) setPerson(card);
      } catch {
        if (!controller.signal.aborted) setError(profileUnavailable);
      }
    }
    void read();
    return () => controller.abort();
  }, [guildId, userId, attempt]);
  return (
    <dialog
      className={styles.panel}
      ref={dialog}
      aria-label="Member profile"
      onClose={(event) => {
        if (!event.currentTarget.open) onClose();
      }}
    >
      <header>
        <strong>Member profile</strong>
        <IconAction
          inDialog
          label="Close profile"
          icon="close"
          onClick={() => dialog.current?.close()}
        />
      </header>
      {person ? (
        <PersonContents person={person} inDialog />
      ) : error ? (
        <div className={styles.notice}>
          <p role="alert">{error}</p>
          {error === profileUnavailable && (
            <a className={styles.all} href={memberPath(guildId, userId)}>
              Check saved history
            </a>
          )}
          <button
            type="button"
            onClick={() => {
              setError(null);
              retry((n) => n + 1);
            }}
          >
            Try again
          </button>
        </div>
      ) : (
        <p className={styles.notice} role="status">
          Loading profile…
        </p>
      )}
    </dialog>
  );
}

export function PersonContents({
  person,
  inDialog = false,
}: {
  person: MemberCard;
  inDialog?: boolean;
}) {
  const { identity, userId, guildId } = person;
  const name = memberHeading(identity.displayLabel, userId);
  const prefix = '/admin/guild/' + encodeURIComponent(guildId);
  return (
    <>
      <ProfileBanner src={person.bannerUrl} guildId={guildId} userId={userId} />
      <div className={styles.body}>
        <div className={styles.title}>
          <DiscordAvatar
            className={styles.portrait}
            userId={userId}
            guildId={guildId}
            url={identity.avatarUrl}
            fallback={
              name !== identity.displayLabel ? '?' : (Array.from(name)[0] ?? '?').toUpperCase()
            }
          />
          <div>
            <h2>
              <bdi>{name}</bdi>
            </h2>
            {identity.username && (
              <p>
                @<bdi>{identity.username}</bdi>
              </p>
            )}
          </div>
        </div>
        <MemberId userId={userId} inDialog={inDialog} />
        <p>{memberPresenceText(person.presenceState, person.recordedOutcome)}</p>
        {person.recorded && (
          <a className={styles.all} href={memberPath(guildId, userId)}>
            Full member history <WorkspaceIcon name="forward" size={16} />
          </a>
        )}
        {person.recentCases.length > 0 && (
          <section>
            <h3>Recent cases</h3>
            {person.recentCases.map((item) => (
              <a key={item.id} href={prefix + '/cases/' + encodeURIComponent(item.id)}>
                <span>
                  {item.latestDetectionType && (
                    <>{formatDetectionType(item.latestDetectionType)} · </>
                  )}
                  {formatDetectionType(item.status)}
                </span>{' '}
                <Timestamp value={item.createdAt} compact />
              </a>
            ))}
          </section>
        )}
        {person.recentReports.length > 0 && (
          <section>
            <h3>Reports about this member</h3>
            {person.recentReports.map((item) => (
              <a key={item.id} href={prefix + '/reports/' + encodeURIComponent(item.id)}>
                {formatDetectionType(item.status)} <Timestamp value={item.createdAt} compact />
              </a>
            ))}
          </section>
        )}
        {person.recentDetections.length > 0 && (
          <section>
            <h3>Recent detections</h3>
            {person.recentDetections.map((item) => (
              <p key={item.id}>
                {formatDetectionType(item.detectionType)}{' '}
                {item.detectedAt && <Timestamp value={item.detectedAt} compact />}
              </p>
            ))}
          </section>
        )}
        {person.recentOutcomes.length > 0 && (
          <section>
            <h3>Moderation history</h3>
            {person.recentOutcomes.map((item) => (
              <p key={item.id}>
                {formatDetectionType(item.outcomeType)}{' '}
                {item.occurredAt && <Timestamp value={item.occurredAt} compact />}
              </p>
            ))}
          </section>
        )}
        {!person.recentOutcomes.length &&
          !person.recentCases.length &&
          !person.recentReports.length &&
          !person.recentDetections.length && (
            <p>No cases, reports or detections for this member on this server.</p>
          )}
      </div>
    </>
  );
}
