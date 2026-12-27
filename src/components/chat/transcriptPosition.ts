import { createContext } from 'react';
import type { VirtualListPosition } from '../../hooks/useVirtualList';

export type TranscriptPosition = { conversationId: string; position: VirtualListPosition };

// Owned by the center pane. No messages or scroll state persist outside the workspace.
export const TranscriptPositionContext = createContext<{
  position: TranscriptPosition | null;
  save(position: TranscriptPosition | null): void;
} | null>(null);
