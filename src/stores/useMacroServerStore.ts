import type { ServerMcp } from '../services/macroPilot/serverMcp';
import type { ServerProviders } from '../services/macroPilot/serverProviders';
import { create } from 'zustand';
import type { ServerAssociation } from '../services/macroPilot/serverAssociation';
import type { OpenLinkResult } from '../services/macroPilot/serverSession';
import type { createOperateServerInboxStore } from './operateServerInboxStore';

type Inbox = ReturnType<typeof createOperateServerInboxStore>;

export interface OperateServerConnection {
  inbox: Inbox['inbox'];
  stream: ReturnType<Inbox['connect']>;
  /** Keep the inventory fresh while a view shows it. */
  watch(): () => void;
}

interface MacroServerState {
  association: ServerAssociation | null;
  operate: OperateServerConnection | null;
  providers: ServerProviders | null;
  mcp: ServerMcp | null;
  /** Absent until the desktop session starts, and in demos. */
  session: {
    openLink(text: string): Promise<OpenLinkResult>;
    dismiss(): void;
    forget(): Promise<void>;
  } | null;
}

/** What the personal server session offers to Settings, Architect and Operate.
 * `composition/macroServerSession.ts` is its only writer. */
export const useMacroServerStore = create<MacroServerState>(() => ({ association: null, operate: null, providers: null, mcp: null, session: null }));
