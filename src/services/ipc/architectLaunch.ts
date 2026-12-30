import type { LaunchFields, LaunchValues } from "../agsdl/launchFields";
import { invoke } from "../tauriRuntimeBridge";
import type { DirEntryDto, EngineSourceOwner, EngineSourceRevision, FileContentDto } from "../../types/generated/ipc";
import type { ImportPreview, VersionKey } from "./architectLibrary";

export const ARCHIVE_RUN_PROJECT = "macro:architect-archive";

export interface LaunchConfiguration {
  workingFolder: string | null;
  remoteMcp?: Record<string, Record<string, RemoteMcpSettings>>;
}

export type McpSecretDelivery = { type: "bearer" } | { type: "header"; name: string };

export type McpAddressScope = "public" | "privateNetwork" | "thisComputer";

export interface RemoteMcpSettings {
  addressScope?: McpAddressScope;
  delivery: Record<string, McpSecretDelivery>;
}

export type LaunchModelOverrides = Readonly<Record<string, { name: string; effort?: string }>>;

export interface LaunchSecret {
  server: string;
  name: string;
  stored: boolean;
  legacyResetRequired?: boolean;
  requestAtRun?: boolean;
}

export type McpToolEffect = "allow" | "ask" | "deny";

export interface AgentMcpAccess {
  equipped: boolean;
  default: McpToolEffect;
  tools: Record<string, McpToolEffect>;
  agentDefault: McpToolEffect;
  agentPatterns: Record<string, McpToolEffect>;
  hostDefault: McpToolEffect;
  hostPatterns: Record<string, McpToolEffect>;
}

export interface LaunchPreview {
  version: VersionKey;
  note: string | null;
  startMessageRequired: boolean;
  entryPrompt?: string;
  startMessageHint: string | null;
  launchFields?: LaunchFields;
  runInputSchema?: unknown;
  workingFolderMode: "perExecution" | "atLaunch";
  automaticWorkingFolder?: string;
  configuration: LaunchConfiguration;
  folderReuseToken: string | null;
  blockers: Array<{ code: string; subject: string; codexPlatform?: "macosArm64" | "linuxArm64" | "unsupported" }>;
  availableModels: string[];
  argenticModels?: string[];
  permissions: ImportPreview;
  consentToken: string | null;
  secrets: LaunchSecret[];
  agentMcp: Record<string, Record<string, AgentMcpAccess>>;
  remoteMcp: Record<string, { url: string; delivery: Record<string, string>; addressScope: McpAddressScope }>;
  remoteMcpSetup: Record<string, { url: string; suggestions: Record<string, McpSecretDelivery>; addressScope: McpAddressScope }>;
  mcpDirectTools: Record<string, string[]>;
  mcpNotes: { server: string; unsupportedEndpoint: boolean }[];
}

export interface LaunchRequest {
  version: VersionKey;
  configuration: LaunchConfiguration;
  expectedAutomaticWorkingFolder: string | null;
  startMessage: string | null;
  launchValues?: LaunchValues;
  name: string | null;
  consentToken: string | null;
  folderReuseToken: string | null;
  modelOverrides: LaunchModelOverrides;
}

interface LaunchReceipt {
  identity: { systemStartId: string; snapshotId: string };
  source: EngineSourceRevision;
}

export interface ArchiveRunRecord {
  agentNames?: Readonly<Record<string, string>>;
  owner: EngineSourceOwner;
  systemLabel: string;
  systemStartId: string;
  version: VersionKey;
  runName: string | null;
  /** The library project that holds the blueprint. */
  projectId: string;
  projectName: string;
}

interface AutomaticFolderSetting {
  path: string;
  custom: boolean;
}

export const architectLaunch = {
  installArgenticConfig: (contents: string) => invoke<void>("architect_launch_install_argentic_config", { contents }),
  prepare: (version: VersionKey, configuration?: LaunchConfiguration, modelOverrides?: LaunchModelOverrides, automaticFolder = false) =>
    invoke<LaunchPreview>("architect_launch_prepare", {
      version, configuration: configuration ?? null, modelOverrides: modelOverrides ?? null,
      ...(automaticFolder ? { automaticFolder } : {}),
    }),
  getAutomaticFolder: () => invoke<AutomaticFolderSetting>("architect_launch_get_automatic_folder"),
  setAutomaticFolder: (folder: string | null) =>
    invoke<AutomaticFolderSetting>("architect_launch_set_automatic_folder", { folder }),
  start: (request: LaunchRequest) => invoke<LaunchReceipt>("architect_launch_start", { request }),
  setSecret: (version: VersionKey, server: string, name: string, value: string, configuration: LaunchConfiguration) =>
    invoke<void>("architect_launch_set_secret", { version, server, name, value, configuration }),
  runRecords: () => invoke<ArchiveRunRecord[]>("architect_launch_run_systems"),
  openFolder: (systemStartId: string) => invoke<void>("architect_launch_open_folder", { systemStartId }),
  /** Paths are relative to the run folder, which only the backend resolves. */
  listFiles: (systemStartId: string, path: string) =>
    invoke<DirEntryDto[]>("architect_launch_list_files", { systemStartId, path }),
  readFile: (systemStartId: string, path: string) =>
    invoke<FileContentDto>("architect_launch_read_file", { systemStartId, path }),
};
