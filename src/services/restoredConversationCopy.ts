import type { MessageImageAttachment } from '../stores/chat/chatLocalSessionState';
import type { ChatMessage } from '../types';

export function formatRestoredCopyTitle(source: string, format: (title: string) => string): string {
  // The native copy command limits titles to 200 Unicode characters.
  const available = Math.max(0, 200 - [...format('')].length);
  return format([...source].slice(0, available).join('').trimEnd()).trim();
}

/** Where a source message's images are read, as the chat store hydrates them. */
export interface RestoredCopyImagePorts {
  cached: (messageId: string) => MessageImageAttachment[] | undefined;
  pilot: (messageId: string) => Promise<MessageImageAttachment[]>;
  restored: (messageId: string) => Promise<MessageImageAttachment[]>;
  /** Archive images are owned: the caller releases them once copied. */
  archive: (message: ChatMessage) => Promise<MessageImageAttachment[]>;
  release: (images: readonly MessageImageAttachment[]) => void;
}

/**
 * Read the source images before publishing the copy, keyed by source message
 * so the native transaction can match them to the new message IDs.
 */
export async function copyRestoredImages(
  messages: readonly ChatMessage[],
  ports: RestoredCopyImagePorts,
): Promise<Record<string, MessageImageAttachment[]>> {
  const result: Record<string, MessageImageAttachment[]> = Object.create(null);
  let totalImageCharacters = 0;
  for (const message of messages) {
    let images: MessageImageAttachment[];
    if (message.portable_history) {
      const owned = await ports.archive(message);
      try { images = owned.map(plain); } finally { ports.release(owned); }
    } else if (message.has_restored_images) {
      images = await ports.restored(message.id);
    } else {
      const cached = ports.cached(message.id) ?? [];
      const pilot = message.role === 'user' ? await ports.pilot(message.id) : [];
      const byId = new Map(cached.map(image => [image.id, image]));
      for (const image of pilot) byId.set(image.id, image);
      images = [...byId.values()];
    }
    totalImageCharacters += images.reduce((total, image) => total + image.dataUrl.length, 0);
    if (totalImageCharacters > 64 * 1024 * 1024) throw new Error('restored_copy_image_limit');
    if (images.length) result[message.id] = images.map(plain);
  }
  return result;
}

function plain(image: MessageImageAttachment): MessageImageAttachment {
  if (!image.dataUrl.startsWith('data:')) throw new Error('restored_copy_image_unavailable');
  return { ...image };
}
