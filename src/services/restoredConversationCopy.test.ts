import { expect, it, mock } from 'bun:test';
import type { MessageImageAttachment } from '../stores/chat/chatLocalSessionState';
import type { ChatMessage } from '../types';
import { copyRestoredImages, formatRestoredCopyTitle, type RestoredCopyImagePorts } from './restoredConversationCopy';

const image = (id: string, dataUrl = 'data:image/png;base64,YQ=='): MessageImageAttachment =>
  ({ id, mimeType: 'image/png', dataUrl, createdAt: 't' });
const message = (id: string, role: ChatMessage['role'], portable = false) => ({
  id, role, conversation_id: 'source', content: '', timestamp: 't',
  ...(portable ? { portable_history: { version: 1 } } : {}),
}) as ChatMessage;

it('keeps the localized copy label within the native limit, even with non-BMP characters', () => {
  const suffix = ' (copie)';
  const title = formatRestoredCopyTitle('😀'.repeat(200), source => source + suffix);
  expect([...title]).toHaveLength(200);
  expect(title).toBe('😀'.repeat(200 - suffix.length) + suffix);
});

it('copies each source image from its own path into plain images of the copy', async () => {
  const cached = image('cached');
  const archived = image('archived');
  const release = mock(() => undefined);
  const ports: RestoredCopyImagePorts = {
    cached: id => (id === 'browser' ? [cached] : undefined),
    pilot: async id => (id === 'sent' ? [image('pilot')] : []),
    restored: async () => [image('already-copied')],
    archive: async () => [archived],
    release,
  };
  const copied = await copyRestoredImages(
    [message('browser', 'user'), message('sent', 'user'), message('imported', 'user', true),
      message('answer', 'assistant'), message('plain', 'user'),
      { ...message('restored', 'assistant'), has_restored_images: true }],
    ports,
  );
  expect(Object.keys(copied).sort()).toEqual(['browser', 'imported', 'restored', 'sent']);
  expect(copied.browser).toEqual([cached]);
  expect(copied.sent.map(item => item.id)).toEqual(['pilot']);
  expect(copied.restored).toEqual([image('already-copied')]);
  // The copy never shares the archive owner of its source.
  expect(copied.imported).toEqual([archived]);
  expect(copied.imported[0]).not.toBe(archived);
  expect(release).toHaveBeenCalledWith([archived]);
});

it('fails the copy rather than lose an image', async () => {
  const ports: RestoredCopyImagePorts = {
    cached: () => [image('remote', 'blob:native')],
    pilot: async () => [],
    restored: async () => [],
    archive: async () => [],
    release: () => undefined,
  };
  await expect(copyRestoredImages([message('m', 'user')], ports))
    .rejects.toThrow('restored_copy_image_unavailable');
});
