import { createContext } from 'react';
import type { RemoteWorkspaceSelection } from '../domains/shell/workspace';

/** An absent override leaves navigation and commands with the current local domain. */
export interface RemoteWorkspaceNavigation {
  selection: RemoteWorkspaceSelection;
  hasArchitectGraph?: boolean;
  newConversation?: () => void;
  stop?: () => void;
}

export const WorkspaceNavigationContext = createContext<RemoteWorkspaceNavigation | null>(null);
