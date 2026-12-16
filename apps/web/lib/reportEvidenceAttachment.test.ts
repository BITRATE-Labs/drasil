import { expect, it } from 'vitest';
import { discordAttachmentUrl, parseAttachment } from './reportEvidenceAttachment';

it('preserves screenshot metadata without a caption and falls back to the Discord proxy', () => {
  const file = 'https://media.discordapp.net/attachments/1/2/picture.png?ex=ffffffff&hm=def';
  expect(
    parseAttachment({
      kind: 'screenshot',
      attachment_id: '2',
      metadata: { name: 'picture.png', size: 45, proxyUrl: file },
    })
  ).toEqual({
    name: 'picture.png',
    id: '2',
    contentType: null,
    url: file,
    size: 45,
  });
  expect(
    parseAttachment({ kind: 'screenshot', attachment_id: null, metadata: null })
  ).toMatchObject({ url: null, name: null });
  expect(parseAttachment({ kind: 'reporter_text', attachment_id: null, metadata: {} })).toBeNull();
});

it('keeps file details when the only saved link cannot be opened', () => {
  const metadata = { name: 'upload.png', proxyUrl: 'https://example.org/upload.png', size: 52 };
  const file = parseAttachment({ kind: 'reported_text', attachment_id: null, metadata });
  expect(file).toMatchObject({ name: 'upload.png', size: 52, url: null });
  expect(file?.linkExpired).toBeUndefined();
  expect(
    parseAttachment({ kind: 'reported_text', attachment_id: null, metadata: { url: ' ' } })
  ).toBeNull();
});

it('recognizes temporary Discord uploads and checks expiry even without an attachment ID', () => {
  const upload = 'https://cdn.discordapp.com/ephemeral-attachments/1/2/detail.png';
  const read = (url: string) =>
    parseAttachment({ kind: 'reported_text', attachment_id: null, metadata: { url } });
  expect(read(upload)?.url).toBe(upload);
  expect(read(upload + '?ex=5a000000')).toMatchObject({ url: null, linkExpired: true });
  expect(read(upload.replace('cdn.discordapp.com', 'example.org'))).toMatchObject({ url: null });
});

it('distinguishes expired attachments from missing metadata and prefers a usable alternative', () => {
  const saved = {
    kind: 'screenshot',
    attachment_id: '2',
    metadata: {
      name: 'old.png',
      url: 'https://cdn.discordapp.com/attachments/1/2/old.png?ex=5a000000',
    },
  };
  expect(parseAttachment(saved)).toMatchObject({
    id: '2',
    name: 'old.png',
    url: null,
    linkExpired: true,
  });
  const proxyUrl = 'https://media.discordapp.net/attachments/1/2/old.png?ex=ffffffff';
  const available = parseAttachment({ ...saved, metadata: { ...saved.metadata, proxyUrl } });
  expect(available?.url).toBe(proxyUrl);
  expect(available?.linkExpired).toBeUndefined();
});

it.each([
  'https://example.com/picture.png',
  'http://cdn.discordapp.com/attachments/1/2/a.png',
  'https://cdn.discordapp.com/not-attachments/a.png',
  'https://cdn.discordapp.com.example.com/attachments/a.png',
  'https://user@cdn.discordapp.com/attachments/1/2/a.png',
  'not a link',
])('does not turn unrecognized attachment metadata into an evidence link (%s)', (url) => {
  expect(discordAttachmentUrl(url)).toBeNull();
  expect(
    parseAttachment({
      kind: 'screenshot',
      attachment_id: '2',
      metadata: { url, name: 'submitted.png' },
    })
  ).toMatchObject({ url: null, name: 'submitted.png' });
});
