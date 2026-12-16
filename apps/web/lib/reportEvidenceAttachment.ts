import type { ReportEvidenceAttachment } from '@drasil/contracts';

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function discordAttachmentUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (
      !['https://cdn.discordapp.com', 'https://media.discordapp.net'].includes(url.origin) ||
      url.username ||
      url.password ||
      !/^\/(?:ephemeral-)?attachments\//.test(url.pathname)
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

// Discord's signed attachment "ex" field is a hexadecimal Unix timestamp.
// Determine availability during the data read so server and client render the same state.
function expired(link: string): boolean {
  const expiry = new URL(link).searchParams.get('ex');
  return (
    !!expiry && /^[a-f0-9]{1,12}$/i.test(expiry) && Number.parseInt(expiry, 16) * 1000 <= Date.now()
  );
}

// Cases and reports read the same report_intake_evidence rows. A file and a
// source message have different destinations, even when only one is available.
export function parseAttachment(row: {
  kind: string;
  attachment_id: string | null;
  metadata: unknown;
}): ReportEvidenceAttachment | null {
  const metadata =
    row.metadata && typeof row.metadata === 'object'
      ? (row.metadata as Record<string, unknown>)
      : {};
  // A stored file can outlive its usable Discord link, even without an attachment ID.
  const saved = [metadata.url, metadata.proxyUrl];
  if (!row.attachment_id && row.kind !== 'screenshot' && !saved.some(readString)) return null;
  const links = saved.map(discordAttachmentUrl).filter((link): link is string => link !== null);
  const url = links.find((link) => !expired(link)) ?? null;
  const size = metadata.size;
  return {
    id: row.attachment_id ?? readString(metadata.id),
    name: readString(metadata.name),
    url,
    ...(!url && links.length ? { linkExpired: true } : {}),
    contentType: readString(metadata.contentType),
    size: typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : null,
  };
}
