import type { useCitationsStore } from '../../stores/useCitationsStore';
import type { useConversationArchiveStore } from '../../stores/useConversationArchiveStore';
import type { useProviderStore } from '../../stores/useProviderStore';
import type { useAppStore } from '../../stores/useAppStore';
import type { useChatStore } from '../../stores/useChatStore';

export interface DesktopStorePorts {
  citations?(): ReturnType<typeof useCitationsStore.getState>;
  archives?(): ReturnType<typeof useConversationArchiveStore.getState>;
  providers?(): ReturnType<typeof useProviderStore.getState>;
  app(): ReturnType<typeof useAppStore.getState>;
  chat(): ReturnType<typeof useChatStore.getState>;
}
