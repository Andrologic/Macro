import { useCallback } from 'react';
import type { MessageImageAttachment } from '../../stores/useChatStore';

interface MessageReplayRequest {
  kind: 'edit' | 'regenerate';
  messageId: string;
  content: string;
  images?: MessageImageAttachment[];
  contextRefs?: import("../../types").PersistedContextReference[];
  hiddenContext?: string;
  replaceStructuredFields?: boolean;
  providerInputItems?: unknown[];
}

interface UseMessageReplayParams {
  editMessage: (
    messageId: string,
    content: string,
    options?: Pick<MessageReplayRequest, 'contextRefs' | 'hiddenContext' | 'replaceStructuredFields' | 'providerInputItems'> & { regenerate?: boolean; previousImages?: MessageImageAttachment[] },
  ) => Promise<void>;
  setMessageImages: (messageId: string, images: MessageImageAttachment[]) => void;
  getMessageImages: (messageId: string) => MessageImageAttachment[];
  onEditCommitted: () => void;
}

/** Replays a turn from an edited or repeated message, restoring its images when the edit is refused. */
export const useMessageReplay = ({
  editMessage,
  setMessageImages,
  getMessageImages,
  onEditCommitted,
}: UseMessageReplayParams) => useCallback(
  async (params: MessageReplayRequest) => {
    const previousImages = params.kind === 'edit' ? getMessageImages(params.messageId) : [];
    if (params.kind === 'edit') setMessageImages(params.messageId, params.images ?? []);
    try {
      await editMessage(params.messageId, params.content, {
        ...(params.kind === 'regenerate' && { regenerate: true }),
        ...(params.kind === 'edit' && (previousImages.length || params.images?.length)
          ? { previousImages } : {}),
        contextRefs: params.contextRefs,
        hiddenContext: params.hiddenContext,
        replaceStructuredFields: params.replaceStructuredFields,
        providerInputItems: params.providerInputItems,
      });
    } catch (error) {
      if (params.kind === 'edit') setMessageImages(params.messageId, previousImages);
      throw error;
    }
    if (params.kind === 'edit') onEditCommitted();
  },
  [editMessage, getMessageImages, onEditCommitted, setMessageImages],
);
