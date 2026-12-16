import { MemberId } from '@/components/members/MemberId';
import { DiscordAvatar } from '@/components/DiscordAvatar';
import { memberHeading } from '@/lib/casePresentation';
import type { CaseUserIdentity } from '@drasil/contracts';

interface CaseIdentityProps {
  readonly identity: CaseUserIdentity;
  readonly guildId: string;
  readonly href?: string;
  readonly headingLevel: 1 | 2;
}

function identityInitial(identity: CaseUserIdentity): string {
  return Array.from(identity.displayLabel.trim())[0]?.toUpperCase() ?? '?';
}

function uniqueIdentityFacts(identity: CaseUserIdentity): Array<[string, string]> {
  const facts: Array<[string, string | null]> = [
    ['Nickname', identity.nickname],
    ['Username', identity.username ? `@${identity.username}` : null],
    ['Global name', identity.globalName],
  ];
  const seen = new Set([identity.displayLabel.trim().toLowerCase()]);

  return facts.flatMap(([label, value]) => {
    const normalized = value?.trim();
    if (!normalized) {
      return [];
    }

    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);

    return [[label, normalized]];
  });
}

export function CaseIdentity({ identity, href, headingLevel, guildId }: CaseIdentityProps) {
  const Heading = headingLevel === 1 ? 'h1' : 'h2';
  const facts = uniqueIdentityFacts(identity);
  const label = memberHeading(identity.displayLabel, identity.id);

  return (
    <div className="case-identity">
      <DiscordAvatar
        className="case-avatar"
        guildId={guildId}
        userId={identity.id}
        url={identity.avatarUrl}
        fallback={label === identity.displayLabel ? identityInitial(identity) : '?'}
      />
      <div className="case-identity-copy">
        <Heading className={headingLevel === 1 ? 'page-title' : undefined}>
          {href ? (
            <a href={href}>
              <bdi>{label}</bdi>
            </a>
          ) : (
            <bdi>{label}</bdi>
          )}
        </Heading>
        <div className="identity-facts" aria-label="Discord identity">
          {facts.map(([label, value]) => (
            <span className="identity-fact" key={`${label}-${value}`}>
              <span className="muted">{label}</span>
              <strong>
                <bdi>{value}</bdi>
              </strong>
            </span>
          ))}
          {headingLevel === 1 ? (
            <MemberId userId={identity.id} key={identity.id} />
          ) : (
            label !== identity.id && (
              <details className="identity-fact">
                <summary className="muted">Discord ID</summary>
                <code>{identity.id}</code>
              </details>
            )
          )}
        </div>
      </div>
    </div>
  );
}
