import { invoke } from '../tauriRuntimeBridge';

/** Address of this computer where the browser brings the answer back. */
export const mcpAccountListen = (): Promise<string> => invoke('mcp_account_listen');
/** Query that the browser received. Rejects once the page expired. */
export const mcpAccountAnswer = (redirectUri: string): Promise<string> => invoke('mcp_account_answer', { redirectUri });
