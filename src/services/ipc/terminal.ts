/** terminal IPC wrappers and frontend adapters. */

import { invoke } from "../tauriRuntimeBridge";
import type {
  TerminalPromptContextInput,
  TerminalSessionDto,
  TerminalTabDto,
} from "./terminal.types";

export async function terminalCreateSession(params: {
  chatAdmission?: import('./chatAdmission').ChatToolAdmission;
  projectId?: string | null;
  cwd?: string | null;
}): Promise<TerminalSessionDto> {
  return invoke<TerminalSessionDto>("terminal_create_session", {
    projectId: params.projectId ?? null,
    ...(params.chatAdmission ? { chatAdmission: { ...params.chatAdmission, requestId: crypto.randomUUID() } } : {}),
    cwd: params.cwd ?? null,
  });
}

export async function terminalRun(params: {
  chatAdmission?: import('./chatAdmission').ChatToolAdmission;
  sessionId: string;
  command: string;
  timeoutMs?: number | null;
  executionId?: string | null;
}): Promise<TerminalSessionDto> {
  return invoke<TerminalSessionDto>("terminal_run", {
    sessionId: params.sessionId,
    command: params.command,
    timeoutMs: params.timeoutMs ?? null,
    executionId: params.executionId ?? null,
    ...(params.chatAdmission ? { chatAdmission: { ...params.chatAdmission, requestId: params.executionId ?? crypto.randomUUID() } } : {}),
  });
}

export async function terminalRead(
  sessionId: string,
): Promise<TerminalSessionDto> {
  return invoke<TerminalSessionDto>("terminal_read", { sessionId });
}

export async function terminalKill(
  sessionId: string,
  executionId?: string | null,
  chatAdmission?: import('./chatAdmission').ChatToolAdmission,
): Promise<TerminalSessionDto> {
  return invoke<TerminalSessionDto>("terminal_kill", {
    sessionId,
    ...(chatAdmission ? { chatAdmission: { ...chatAdmission, requestId: crypto.randomUUID() } } : {}),
    executionId: executionId ?? null,
  });
}

export async function terminalListTabs(): Promise<TerminalTabDto[]> {
  return invoke<TerminalTabDto[]>("terminal_list_tabs");
}

export async function terminalCreateRunTab(params: {
  systemStartId: string;
  label: string;
  title: string;
  promptContext?: TerminalPromptContextInput | null;
}): Promise<TerminalTabDto> {
  return invoke<TerminalTabDto>("terminal_create_run_tab", {
    systemStartId: params.systemStartId,
    label: params.label,
    title: params.title,
    promptContext: params.promptContext ?? null,
  });
}

export async function terminalReconnectTab(
  tabId: string,
): Promise<TerminalTabDto> {
  return invoke<TerminalTabDto>("terminal_reconnect_tab", { tabId });
}

export async function terminalWriteInput(params: {
  tabId: string;
  input: string;
}): Promise<void> {
  return invoke("terminal_write_input", {
    tabId: params.tabId,
    input: params.input,
  });
}

export async function terminalResize(params: {
  tabId: string;
  cols: number;
  rows: number;
}): Promise<void> {
  return invoke("terminal_resize", {
    tabId: params.tabId,
    cols: params.cols,
    rows: params.rows,
  });
}

export async function terminalExecuteCommand(params: {
  tabId: string;
  command: string;
}): Promise<TerminalTabDto> {
  return invoke<TerminalTabDto>("terminal_execute_command", {
    tabId: params.tabId,
    command: params.command,
  });
}

export async function terminalInterrupt(
  tabId: string,
): Promise<TerminalTabDto> {
  return invoke<TerminalTabDto>("terminal_interrupt", { tabId });
}

export async function terminalClearTab(tabId: string): Promise<TerminalTabDto> {
  return invoke<TerminalTabDto>("terminal_clear_tab", { tabId });
}

export async function terminalCloseTab(tabId: string): Promise<void> {
  return invoke("terminal_close_tab", { tabId });
}
