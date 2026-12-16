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
