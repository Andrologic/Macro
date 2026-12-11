// Core types for the Macro application

import type { SupportedLanguage } from '../i18n/languages';
import type { IconName } from './icon';
import type { SystemStartId, SourceRevision, ActivationId, Sequence } from './agsdlExecution';
import type { Citation } from './citation';

export type ProjectStatus = 'active' | 'paused' | 'archived';
export type ProjectPathKind = 'windows' | 'wsl';
export type PlanStatus = 'Draft' | 'Validated' | 'InProgress' | 'Completed' | 'Cancelled';
export type TaskStatus =
  | 'Pending'
  | 'InProgress'
  | 'AwaitingResponse'
  | 'InReview'
  | 'Completed'
  | 'Failed'
  | 'Blocked';
export type MessageRole = 'user' | 'assistant';
export type ChatCompletionReason =
  | 'completed'
  | 'length'
  | 'length_recovered'
  | 'incomplete'
  | 'incomplete_recovered'
  | 'tool_turn_limit'
  | 'tool_loop'
  | 'post_tool_empty_fallback'
  | (string & {});
export interface GenerationAttempt {
  id: string;
  status: 'completed' | 'partial' | 'abandoned';
  /** Text emitted by this provider request, before overlap removal. */
  rawText: string;
  /** Portion accepted into the assistant response. */
  acceptedText: string;
  /** Null means the provider did not report an attributable cost. */
  costUsd: number | null;
}
export type FileOperation = 'Create' | 'Modify' | 'Delete' | 'Rename';
export type GitNodeStatus = 'added' | 'modified' | 'deleted' | 'renamed';
export type AppMode = 'Architect' | 'Implement' | 'Chat';
export type ConversationScopeMode = AppMode;
export type AgentType = 'build' | 'plan';

// Plan Node types for dependency graph
export type PlanNodeStatus = 'pending' | 'in-progress' | 'completed' | 'blocked';
export type PlanNodeType = 'spec' | 'feature' | 'task' | 'milestone';
export type PlanNodeTodoStatus = 'pending' | 'in-progress' | 'done';
export type PlanTaskArtifactContentType = 'markdown' | 'json' | 'text';
export type GitFlowBranchType = 'plan' | 'feature' | 'release' | 'hotfix' | 'bugfix';
export type StandaloneTaskKind = 'feature' | 'bugfix' | 'hotfix' | 'direct';
export type CompletionMergePolicy = 'merge_commit' | 'fast_forward';
export type ProjectGitSetupState =
  | 'unknown'
  | 'not_git'
  | 'unborn'
  | 'single_main_only'
  | 'ready'
  | 'needs_branch_confirmation';
export type ProjectGitRepoResolution =
  | 'none'
  | 'selected_folder'
  | 'parent_repo'
  | 'new_local_repo';
export type ProjectGitSetupAction = 'initialize_repo' | 'create_initial_commit' | 'create_develop';
export type ProjectGitSetupRiskFlag = 'env_file' | 'dependency_dir' | 'build_output';
export type ProjectAccessBlockingReason =
  | 'dirty_worktree'
  | 'live_terminal'
  | 'last_actionable_plan'
  | 'last_actionable_feature'
  | 'last_actionable_task';

export interface ProjectGitFlowSettings {
  baseBranch: string;
  mainBranch: string;
  completionMergePolicy?: CompletionMergePolicy;
  planBranchTemplate: string;
  featureBranchTemplate: string;
  standaloneFeatureBranchTemplate: string;
  releaseBranchTemplate: string;
  hotfixBranchTemplate: string;
  bugfixBranchTemplate: string;
}

export interface ProjectGitFlowDetection {
  repoDetected: boolean;
  branches: string[];
  currentBranch?: string | null;
  suggestedMainBranch?: string | null;
  suggestedBaseBranch?: string | null;
  suggestedCommitBranch?: string | null;
  requiresConfirmation: boolean;
  setupState: ProjectGitSetupState;
  hasInitialCommit: boolean;
  resolvedRepoRootPath?: string | null;
  repoResolution: ProjectGitRepoResolution;
  initialCommitPreviewPaths: string[];
  initialCommitPreviewCount: number;
  initialCommitRiskFlags: ProjectGitSetupRiskFlag[];
  recommendedActionSequence: ProjectGitSetupAction[];
}

export interface ProjectGitSetupCommitResult {
  project: Project;
  detection: ProjectGitFlowDetection;
}

export interface ProjectAccessMigrationItem {
  count: number;
  labels: string[];
}

export interface ProjectAccessMigrationSummary {
  plans: ProjectAccessMigrationItem;
  manualFeatures: ProjectAccessMigrationItem;
  tasks: ProjectAccessMigrationItem;
  worktrees: ProjectAccessMigrationItem;
  predictedBranches: ProjectAccessMigrationItem;
  planNodes: ProjectAccessMigrationItem;
  executionTargets: ProjectAccessMigrationItem;
}

export interface ProjectAccessChangePreview {
  projectId: string;
  targetReadOnly: boolean;
  canApply: boolean;
  requiresConfirmation: boolean;
  blockingReasons: ProjectAccessBlockingReason[];
  migrationSummary: ProjectAccessMigrationSummary;
}

export interface PlanNode {
  id: string;
  title: string;
  description?: string;
  type: PlanNodeType;
  status: PlanNodeStatus;
  /** Exact Implement runtime status. Optional for backward compatibility with legacy plans. */
  executionStatus?: TaskStatus;
  dependencies: string[];
  todos?: PlanNodeTodo[];
  artifactContracts?: PlanNodeArtifactContract[];
  assignedBranch?: string;
  branchType?: Exclude<GitFlowBranchType, 'plan'>;
  branchSlug?: string;
  projectId?: string;
  projectIds?: string[];
  /** Mode snapshot used when this plan target was accepted. */
  executionModesByProjectId?: Record<string, 'git' | 'direct'>;
  directCheckpointIdsByProjectId?: Record<string, string>;
  estimatedTime?: string;
  archivedAt?: string | null;
  archiveReason?: string | null;
  mergedAt?: string | null;
}

export interface PlanNodeTodo {
  id: string;
  title: string;
  description?: string;
  status: PlanNodeTodoStatus;
}

export interface PlanNodeArtifactContract {
  id: string;
  title: string;
  kind: string;
  description?: string;
  required: boolean;
}

export interface PlanTaskArtifact {
  id: string;
  planId: string;
  taskId: string;
  kind: string;
  title: string;
  summary: string;
  contentType: PlanTaskArtifactContentType;
  path: string;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  contractId?: string;
  supersedes?: string;
}

export interface PlanTaskArtifactReview {
  artifactId: string;
  taskId: string;
  validatedAt: string;
  validatedBy: string;
}

export interface PlanEdge {
  id: string;
  source: string;
  target: string;
}

// Predicted Git Flow types
export interface PredictedBranch {
  id: string;
  name: string;
  color: string;
  parentBranch: string | null;
  projectId: string;
  taskIds: string[];
  branchType?: GitFlowBranchType;
  branchSlug?: string;
  status: 'pending' | 'active' | 'merged';
}

export interface TaskExecutionTarget {
  projectId: string;
  branchName: string;
  targetBranchName?: string;
  // Persist the mode selected when the task is created. A project can gain a
  // Git repository later without changing how an existing task must run.
  executionMode?: 'git' | 'direct';
  checkpointId?: string;
  // Direct Git tasks remember the commit that was checked out at creation so
  // the review can recognize a completed commit after an application restart.
  baseCommitHash?: string;
  // `worktree` tasks run in dedicated task worktrees, while
  // `repository_root` targets operate directly in the parent repository.
  executionKind?: 'worktree' | 'repository_root';
  worktreeKey: string;
  repoPath?: string;
  planBranchName?: string;
  predictedBranchId?: string | null;
}

export type ImplementTaskSource = 'architect' | 'plan_finalization' | 'standalone' | 'agsdl';

export interface PredictedCommit {
  id: string;
  branchId: string;
  message: string;
  taskId?: string;
  status: 'pending' | 'done';
}

// Plan Block for interactive messages
export interface PlanBlock {
  id: string;
  type: 'spec' | 'task-group' | 'dependency';
  title: string;
  items: PlanBlockItem[];
  status: 'draft' | 'accepted' | 'rejected';
}

export interface PlanBlockItem {
  id: string;
  text: string;
  checked: boolean;
}

export interface WorkspaceFileReference {
  id: string;
  path: string;
  relativePath: string;
  projectId?: string | null;
  projectName?: string | null;
  language?: string | null;
  sizeBytes?: number | null;
  modified?: string | null;
  isFocused?: boolean;
}

// Context references for chat composer (nodes, branches, skills, files, sources)
export type ContextRefKind = 'plan-node' | 'predicted-branch' | 'skill' | 'file' | 'source' | 'agsdl' | 'conversation';

interface AgsdlReferenceIdentity {
  id: string;
  conversationId: string;
  document: 'agsdl';
  path: string;
  title: string;
  relatedPaths?: string[];
}

type DocumentIdentity = { blueprintId: string; planId?: never; branchName?: never } |
  { blueprintId?: never; planId: string; branchName: string };
export type AgsdlDocumentReference = AgsdlReferenceIdentity & DocumentIdentity & {
  contextKind?: 'document';
  version: string;
  persistedRevision: number;
  diagnostic?: string;
}
export interface AgsdlRuntimeReference extends AgsdlReferenceIdentity {
  blueprintId?: never;
  planId: string;
  branchName: string;
  contextKind: 'runtime';
  systemStartId: SystemStartId;
  source: SourceRevision;
  activationId?: ActivationId;
  cursor: Sequence;
  diagnosticSelection?: readonly { readonly id: string; readonly sequence: Sequence }[];
  version?: never;
  persistedRevision?: never;
  diagnostic?: never;
}
export type AgsdlSelectionReference = AgsdlDocumentReference | AgsdlRuntimeReference;

export interface ConversationContextSource {
  conversationId: string;
  archive?: ArchiveContextSelection;
}

/** Persisted data selector. Native storage revalidates every subsequent read. */
export interface ArchiveContextSelection {
  conversationId: string;
  selector: import('./generated/ipc').ArchiveSelector;
  resourceUuid: string;
  ordinal: string;
  manifest: string;
  sha256: string;
  start: string;
  end: string;
}

export interface ContextReference {
  id: string;
  kind: ContextRefKind;
  title: string;
  subtitle?: string;
  data: PlanNode | PredictedBranch | SkillManifest | WorkspaceFileReference | Citation | AgsdlSelectionReference | ConversationContextSource;
}

export interface PersistedContextReference {
  agsdl?: AgsdlSelectionReference;
  id: string;
  kind: ContextRefKind;
  title: string;
  subtitle?: string;
  skillFilePath?: string | null;
  contentHash?: string;
  location?: SkillLocation;
  source?: SkillSource;
  path?: string;
  relativePath?: string;
  projectId?: string | null;
  projectName?: string | null;
  snippet?: string;
  sourceLabel?: string;
  url?: string;
  conversationId?: string;
  archive?: ArchiveContextSelection;
  sourceUpdatedAt?: string;
}

// Activity indicator for projects
export type ProjectActivity = 'idle' | 'ai-active' | 'completed' | 'error';
export type AuthStatus = 'authenticated' | 'unauthenticated' | 'loading';
export type ThemeMode = 'light' | 'dark' | 'system';
export type Language = SupportedLanguage;
/** Provider-defined reasoning level. Known values are ordered in reasoningCatalog.ts. */
export type ReasoningEffort = string;
export type ReasoningTransportMode =
  | 'none'
  | 'openai_effort'
  | 'openrouter_reasoning'
  | 'deepseek_thinking'
  | 'kimi_fixed';
export type ReasoningCapabilitySource =
  | 'none'
  | 'manual_override'
  | 'provider_metadata'
  | 'models_dev'
  | 'embedded_catalog';
export interface ReasoningCapability {
  reasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  transportMode: ReasoningTransportMode;
  configurable: boolean;
  source: ReasoningCapabilitySource;
}
export type CodeOverflowMode = 'wrap' | 'horizontal_scroll';

// Tools & MCP types
export type ToolStatus = 'enabled' | 'disabled' | 'error' | 'loading';
export type ToolCategory = 'git' | 'filesystem' | 'web' | 'database' | 'terminal' | 'ai' | 'productivity' | 'external';
export type MCPServerStatus = 'online' | 'offline' | 'degraded' | 'unconfigured';
export type MCPServerCategory = 'database' | 'productivity' | 'communication' | 'development' | 'ai' | 'other';
export type MCPTransportType = 'stdio' | 'sse' | 'streamable_http';
export type ToolRiskLevel = 'strict' | 'balanced' | 'yolo';
export type ToolSecurityActionGroup = 'observe' | 'change' | 'escape';
export type ToolSecurityDecision = 'allow' | 'ask' | 'deny';
export type ToolApprovalCategory = 'modify' | 'delete' | 'web' | 'system';

export interface ApiContract {
  id: string;
  name: string;
  endpoint: string;
  method: string;
}

// Tools interfaces
export interface Tool {
  id: string;
  name: string;
  category: ToolCategory;
  status: ToolStatus;
  description: string;
  icon: IconName;
  config?: Record<string, unknown>;
}

export interface ToolSettings {
  tools: Record<string, Tool>;
}

// MCP Server interfaces
export interface MCPStdioTransportConfig {
  type: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface MCPHttpTransportConfig {
  type: 'sse' | 'streamable_http';
  url: string;
  headers?: Record<string, string>;
}

export type MCPTransportConfig = MCPStdioTransportConfig | MCPHttpTransportConfig;

export type MCPProtocolMode = 'auto' | 'legacy' | 'modern';

export interface MCPProtocolSettings {
  mode?: MCPProtocolMode;
  probeTimeoutMs?: number;
}

export interface MCPOAuthAuthorization {
  type: 'oauth';
  clientId?: string;
  clientSecretRef?: string;
  clientMetadataUrl?: string;
  scopes?: string[];
}

export type MCPAuthorization = MCPOAuthAuthorization;

export interface MCPServerDefinition {
  name?: string;
  description?: string;
  category?: string;
  icon?: string;
  website?: string;
  enabled?: boolean;
  transport: MCPTransportConfig;
  protocol?: MCPProtocolSettings;
  authorization?: MCPAuthorization;
  startupTimeoutMs?: number;
  operationTimeoutMs?: number;
  maxConcurrentOperations?: number;
  disabledTools?: string[];
}

export interface MCPTool {
  id: string;
  serverId: string;
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  enabled?: boolean;
  discoveredAt?: string;
}

export interface MCPServer {
  id: string;
  name: string;
  category: MCPServerCategory;
  status: MCPServerStatus;
  description: string;
  icon: IconName;
  website?: string;
  transport?: MCPTransportConfig;
  protocol?: MCPProtocolSettings;
  authorization?: MCPAuthorization;
  startupTimeoutMs?: number;
  operationTimeoutMs?: number;
  maxConcurrentOperations?: number;
  disabledTools?: string[];
  tools?: MCPTool[];
  lastErrorCode?: string | null;
  lastError?: string | null;
  discoveredAt?: string | null;
  config?: Record<string, unknown> & { enabled?: boolean };
}

export interface MCPServerSettings {
  servers: Record<string, MCPServer>;
}

export type SkillSourceKind = 'global' | 'project';
export type SkillSourceNamespace = 'agents' | 'codex' | 'opencode' | 'claude' | string;
export type SkillLocationKind = 'local' | 'remote' | 'bundled';
export type SkillDiagnosticSeverity = 'error' | 'warning' | 'info';

export interface SkillProjectRoot {
  projectId: string;
  projectName: string;
  path: string;
}

export interface SkillSource {
  kind: SkillSourceKind;
  namespace?: SkillSourceNamespace;
  rootId?: string;
  priority?: number;
  projectId?: string | null;
  projectName?: string | null;
  rootPath: string;
  skillRootPath?: string;
}

export type SkillResourceKind = 'reference' | 'asset' | 'script';

export interface SkillResource {
  path: string;
  kind: SkillResourceKind;
  sizeBytes: number;
}

export interface SkillLocation {
  kind: SkillLocationKind;
  uri: string;
}

export interface SkillDiagnostic {
  severity: SkillDiagnosticSeverity;
  code: string;
  message: string;
}

export interface SkillManifest {
  id: string;
  name: string;
  description: string;
  license?: string | null;
  compatibility?: string | null;
  allowedTools?: string | null;
  metadata?: Record<string, string>;
  rootPath?: string | null;
  skillFilePath?: string | null;
  location?: SkillLocation;
  source: SkillSource;
  resources: SkillResource[];
  scripts: SkillResource[];
  diagnostics?: SkillDiagnostic[];
  specCompliant?: boolean;
  shadowedBySkillId?: string | null;
  contentHash?: string;
  validationErrors: string[];
  isValid: boolean;
}

export interface SkillSettings {
  enabled: boolean;
  scriptsEnabled: boolean;
  trust?: {
    contentHash: string;
    grantedAt: string;
    grantedBy: 'user';
  };
}

export interface SkillPermissionSnapshotEntry {
  skillId: string;
  enabled: boolean;
  scriptsEnabled: boolean;
  hasScripts: boolean;
  contentHash?: string;
  trustedContentHash?: string;
}

export interface SkillPermissionSnapshot {
  conversationId: string;
  turnId: string;
  capturedAt: string;
  skills: Record<string, SkillPermissionSnapshotEntry>;
}

export interface SkillActivation {
  skillId: string;
  activatedAt: string;
  body: string;
  contentHash?: string;
  locationUri?: string;
  skillFilePath?: string | null;
}

export type SkillTurnFeedbackStatus = 'loaded' | 'blocked' | 'ignored';

export type SkillTurnFeedbackAction = 'open_settings' | 'refresh';

export interface SkillTurnFeedbackItem {
  skillId?: string;
  title: string;
  status: SkillTurnFeedbackStatus;
  reason?: string;
  action?: SkillTurnFeedbackAction;
}

export interface SkillTurnFeedback {
  messageId: string;
  loaded: SkillTurnFeedbackItem[];
  warnings: SkillTurnFeedbackItem[];
}

export interface SkillScriptExecutionContext {
  projectId: string | null;
  workspacePath: string | null;
}

export interface SkillScriptRunRequest {
  /** Captured by the caller, never inferred from the current UI selection. */
  executionContext?: SkillScriptExecutionContext;
  skillId: string;
  scriptPath: string;
  args?: string[];
  timeoutMs?: number | null;
  allowWorkspace?: boolean;
}

export interface SkillScriptRunResult {
  skillId: string;
  scriptPath: string;
  stdout: string;
  stderr: string;
  exitCode?: number | null;
  timedOut: boolean;
  truncated: boolean;
}

export interface SkillTemplateCreateResult {
  skill: SkillManifest;
  folderPath: string;
  skillFilePath: string;
}

export interface SkillTemplateCreateRequest {
  name: string;
  description: string;
  destinationKind: 'global' | 'project';
  destinationId?: string | null;
  projectId?: string | null;
  projectRoots?: SkillProjectRoot[];
}

export interface SkillLocationOpenRequest {
  skillId: string;
  target: 'skillFile' | 'folder';
  projectRoots?: SkillProjectRoot[];
}

export interface ProjectDependency {
  id: string;
  type: 'runtime' | 'development' | 'peer';
  version: string;
}

export interface ProjectMetadata {
  description: string;
  tags: string[];
  team_members: string[];
  api_contracts: ApiContract[];
  dependencies: ProjectDependency[];
}

export interface Project {
  id: string;
  name: string;
  mountName: string;
  path: string;
  pathKind?: ProjectPathKind;
  wslDistro?: string | null;
  wslLinuxPath?: string | null;
  created_at: string;
  status: ProjectStatus;
  archivedAt?: string | null;
  archivedFromStatus?: Exclude<ProjectStatus, 'archived'> | null;
  groupArchivePreviousStatus?: ProjectStatus | null;
  groupArchivePreviousArchivedAt?: string | null;
  groupArchivePreviousArchivedFromStatus?: Exclude<ProjectStatus, 'archived'> | null;
  gitFlowSettings?: ProjectGitFlowSettings;
  userReadOnly?: boolean;
  directEdit?: boolean;
  gitSetupState?: Extract<ProjectGitSetupState, 'unknown' | 'ready' | 'not_git' | 'unborn'>;
  isReadOnly?: boolean;
  readOnlyReason?: 'manual' | 'missing_git' | 'missing_initial_commit' | 'manual_and_missing_git' | null;
  metadata: ProjectMetadata;
}

export interface ProjectGroup {
  id: string;
  name: string;
  isOpen: boolean;
  projects: Project[];
}

export interface ProjectRegistry {
  standaloneProjects: Project[];
  projectGroups: ProjectGroup[];
}

export interface GlobalProject {
  groupId: string;
  name: string;
  subProjects: Project[];
  subProjectIds: string[];
  primarySubProjectId: string | null;
}

export interface ProjectMount {
  projectId: string;
  groupId: string | null;
  mountName: string;
  displayName: string;
  workspacePath: string | null;
  isReadOnly?: boolean;
  executionMode?: 'git' | 'direct' | 'blocked' | 'invalid';
  executionModeReason?: string;
}

export interface FileChange {
  path: string;
  operation: FileOperation;
  diff_preview: string;
}

export interface Task {
  /** Read-only projection of a native Agent. Native journal owns its state. */
  workflow_execution?: import('./workflowAgentTask').WorkflowAgentTaskReference;
  id: string;
  plan_id: string;
  project_id: string;
  project_ids?: string[];
  context_project_ids?: string[];
  title: string;
  description: string;
  status: TaskStatus;
  dependencies: string[];
  estimated_changes: FileChange[];
  code_diff?: CodeDiff;
  draft?: boolean;
  standalone_kind?: 'legacy' | 'manual_feature';
  task_kind?: StandaloneTaskKind | null;
  base_branch?: string | null;
  feature_slug?: string | null;
  conversation_id?: string | null;
  archived_at?: string | null;
  archive_reason?: string | null;
  merged_at?: string | null;
  needs_revalidation?: boolean;
  task_source?: ImplementTaskSource;
  assigned_branch?: string;
  branch_name?: string;
  branch_id?: string | null;
  branch_task_index?: number;
  blocked_by_task_ids?: string[];
  blocked_by?: string[];
  is_blocked?: boolean;
  is_ready?: boolean;
  sequence_index?: number;
  execution_targets?: TaskExecutionTarget[];
  todos?: PlanNodeTodo[];
}

export interface GitNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  status?: GitNodeStatus;
  children?: GitNode[];
}

export interface PredictedGitTree {
  branch: string;
  structure: GitNode[];
  modified_files_count: number;
}

export interface Plan {
  id: string;
  description: string;
  created_at: string;
  updated_at: string;
  status: PlanStatus;
  project_ids: string[];
  context_project_ids?: string[];
  tasks: Task[];
  predicted_git_trees: Record<string, PredictedGitTree>;
}

export interface CodeDiff {
  file_path: string;
  old_content: string;
  new_content: string;
  language: string;
}

export type ToolTraceStatus =
  | 'running'
  | 'pending_approval'
  | 'denied'
  | 'done';

export type ToolTraceExecutionMode = 'sequential' | 'parallel';

export interface ToolTrace {
  tool_call_id: string;
  tool_name: string;
  detail?: string;
  status: ToolTraceStatus;
  visible_offset?: number;
  execution_mode?: ToolTraceExecutionMode;
  batch_id?: string;
  order?: number;
  started_at_ms?: number;
  completed_at_ms?: number;
  /** Reconciled after loading a persisted trace; never proof that an effect did not occur. */
  recovery_state?: 'completed' | 'live' | 'replayable' | 'unknown';
}

export interface PendingToolApproval {
  /** Absent for a live resolver; interrupted requests require a new turn. */
  recoveryState?: 'interrupted';
  mcpIdentity?: { serverId: string; toolName: string };
  conversationId: string;
  assistantMessageId: string;
  toolCallId: string;
  toolId: string;
  actionGroup: ToolSecurityActionGroup;
  riskLevel: ToolRiskLevel;
  isDestructive?: boolean;
  summary: string;
  detail?: string;
  args?: Record<string, unknown>;
  rememberKey: string;
  canApproveForConversation?: boolean;
}

export interface AgentCodeCheckpointFileSnapshot {
  exists: boolean;
  content: string | null;
  revision?: string | null;
  isBinary?: boolean;
  size?: number;
  encoding?: string | null;
  language?: string | null;
  unixMode?: number | null;
}

export type AgentCodeCheckpointFileStatus = 'created' | 'modified' | 'deleted';

export interface AgentCodeCheckpointFile {
  path: string;
  realPath: string;
  projectId?: string | null;
  mountName?: string | null;
  workspacePath?: string | null;
  workspaceScope?: string | null;
  allowOutsideWorkspace?: boolean;
  status: AgentCodeCheckpointFileStatus;
  before: AgentCodeCheckpointFileSnapshot;
  after: AgentCodeCheckpointFileSnapshot;
}

export interface AgentCodeCheckpoint {
  id: string;
  conversationId: string;
  turnId?: string | null;
  assistantMessageId: string;
  toolCallId: string;
  toolName: string;
  sequence: number;
  createdAt: string;
  files: AgentCodeCheckpointFile[];
}

export type AgentCodeReplayFileAction = 'modify' | 'delete' | 'restore';

export interface AgentCodeReplayPreviewFile {
  path: string;
  realPath: string;
  action: AgentCodeReplayFileAction;
  status: AgentCodeCheckpointFileStatus;
  projectId?: string | null;
  mountName?: string | null;
  workspacePath?: string | null;
  workspaceScope?: string | null;
  allowOutsideWorkspace?: boolean;
  target: AgentCodeCheckpointFileSnapshot;
  expectedCurrent?: AgentCodeCheckpointFileSnapshot;
  current?: AgentCodeCheckpointFileSnapshot;
  hasExternalChanges?: boolean;
}

export interface AgentCodeReplayPreview {
  conversationId: string;
  messageId: string;
  targetCheckpointId: string | null;
  affectedFiles: AgentCodeReplayPreviewFile[];
  hasExternalChanges?: boolean;
}

export interface ConversationApprovalGrant {
  toolId: string;
  rememberKey: string;
  createdAt: string;
}

export type ContextFootprintThreshold =
  | 'none'
  | 'background'
  | 'blocking'
  | 'degraded';

export type ContextFootprintReason =
  | 'below_threshold'
  | 'total_context_ratio'
  | 'hidden_context_ratio'
  | 'tool_turn_count'
  | 'post_compaction_overflow'
  | 'hard_stop_ratio'
  | 'model_window_shrank'
  | 'manual_compaction_required';

export type ModelContextLimitSource =
  | 'model_metadata'
  | 'provider_metadata'
  | 'user_override'
  | 'models_dev'
  | 'provider_overflow_error'
  | 'macro_fallback';

export type ModelContextLimitConfidence =
  | 'verified'
  | 'configured'
  | 'catalog'
  | 'learned'
  | 'fallback';

export interface ContextFootprint {
  totalEstimatedTokens: number;
  serializedPayloadTokens?: number;
  messageTokens: number;
  visibleMessageTokens?: number;
  providerInputTokens?: number;
  hiddenContextTokens: number;
  systemTokens: number;
  toolSchemaTokens: number;
  imagePlaceholderTokens: number;
  imageCount?: number;
  imagesWithKnownDimensions?: number;
  imageTransportBytes?: number;
  imageEstimateConfidence?:
    | 'model_formula'
    | 'provider_formula'
    | 'fallback'
    | 'unknown';
  hardStopEstimatedTokens?: number;
  citationTokens: number;
  summaryTokens?: number;
  latestUserContextTokens?: number;
  latestUserBlockableTokens?: number;
  modelContextWindowTokens: number;
  inputLimitTokens?: number;
  outputLimitTokens?: number;
  contextLimitSource?: ModelContextLimitSource;
  isContextLimitAuthoritative?: boolean;
  contextLimitConfidence?: ModelContextLimitConfidence;
  contextLimitWarning?: string;
  previousModelContextWindowTokens?: number;
  modelContextWindowShrank?: boolean;
  marginTokens?: number;
  reservedTokens: number;
  outputReserveTokens?: number;
  usableContextTokens: number;
  threshold: ContextFootprintThreshold;
  reason: ContextFootprintReason;
  totalContextRatio: number;
  usableContextRatio: number;
  hiddenContextRatio: number;
  hardStopRatio: number;
  isHardStop: boolean;
  toolTurnCount: number;
}

export interface ContextCompactionDecisionAudit {
  providerId?: string | null;
  providerType?: string | null;
  modelId?: string | null;
  trigger?: ContextCompactionKind | ContextCompactionTrigger | null;
  result?: string | null;
  reason?: ContextFootprintReason | string | null;
  modelContextWindowTokens?: number | null;
  inputLimitTokens?: number | null;
  outputLimitTokens?: number | null;
  outputReserveTokens?: number | null;
  reservedTokens?: number | null;
  usableContextTokens?: number | null;
  totalEstimatedTokens?: number | null;
  usableContextRatio?: number | null;
  totalContextRatio?: number | null;
  threshold?: ContextFootprintThreshold | null;
  contextLimitSource?: ModelContextLimitSource | null;
  isContextLimitAuthoritative?: boolean | null;
  contextLimitConfidence?: ModelContextLimitConfidence | null;
  contextLimitWarning?: string | null;
  autoCompactionEnabled?: boolean | null;
  formula?: string | null;
  completionReason?: ChatCompletionReason | null;
  compactionMethod?: string | null;
  prunedElements?: Array<{
    messageId: string;
    toolName: string;
    target: string;
    reason: string;
    estimatedTokensSaved: number;
  }>;
  estimatedTokensGained?: number | null;
  pruningEstimatedTokensGained?: number | null;
  checkpointDecision?: string | null;
  checkpointInvalidated?: boolean | null;
  promptCacheCompatibility?: string | null;
}

export type ContextCompactionKind =
  | 'background'
  | 'blocking'
  | 'model_switch'
  | 'overflow_recovery'
  | 'safety_prestream'
  | 'stream_overflow'
  | 'manual';

export type ContextCompactionTrigger =
  | 'manual'
  | 'model_switch'
  | 'safety_prestream'
  | 'stream_overflow';

export type CompactionPass = 'normal' | 'forced' | 'ultra';
export type CompactionSummarySource = 'model' | 'fallback';
export type CompactionCheckpointHealth = 'ok' | 'degraded' | 'fallback';

export type ToolContextDigestKind =
  | 'file_read'
  | 'web_result'
  | 'git_result'
  | 'terminal_result'
  | 'tool_result';

export interface ToolContextDigestEntry {
  tool_name: string;
  target: string;
  kind: ToolContextDigestKind;
  evidence_excerpt: string;
  source_message_id: string;
  hash: string;
  timestamp?: string;
}

export interface ConversationCompactionState {
  conversationId: string;
  upToMessageId: string;
  summaryText: string;
  toolDigest: ToolContextDigestEntry[];
  usedSourcePassageIds: string[];
  interestingSourcePassageIds: string[];
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  fingerprint: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  prunedToolContextMessageIds?: string[];
  reservedTokens?: number;
  outputReserveTokens?: number;
  footprintBefore?: ContextFootprint;
  footprintAfter?: ContextFootprint;
  degradedReason?: ContextFootprintReason | null;
  compactionKind?: ContextCompactionKind;
  compactionPass?: CompactionPass;
  summaryFormatVersion?: number;
  summarySource?: CompactionSummarySource;
  policyVersion?: number;
  fingerprintInputsJson?: string;
  sourceHashesJson?: string;
  modelContextWindowTokens?: number;
  providerId?: string | null;
  modelId?: string | null;
  checkpointHealth?: CompactionCheckpointHealth;
  lastTrigger?: ContextCompactionTrigger;
}

export interface ChatGptProviderTurnState {
  provider: 'chatgpt';
  response_id?: string;
  output_items: unknown[];
}

export type ProviderTurnState = ChatGptProviderTurnState;

export interface QuestionStep {
  id: string;
  prompt: string;
  choices: [string, string, string];
  free_text_placeholder?: string;
}

export interface QuestionnairePayload {
  intro?: string;
  questions: QuestionStep[];
  source?: 'tool' | 'legacy_quick_replies';
}

export interface QuestionnaireResponseSummaryItem {
  id: string;
  prompt: string;
  answer: string;
}

export interface QuestionnaireResponseSummary {
  assistantMessageId: string;
  source?: QuestionnairePayload['source'];
  originToolCallId?: string;
  items: QuestionnaireResponseSummaryItem[];
}

export interface ConversationQuestionnaireDraft {
  mode?: 'pending_reply' | 'editing_response';
  assistantMessageId: string;
  responseMessageId?: string;
  currentStepIndex: number;
  answersByStepId: Record<string, string>;
  draftTextByStepId: Record<string, string>;
}

export interface ConversationQuestionnaireState {
  conversationId: string;
  taskId: string | null;
  mode: 'pending_reply' | 'editing_response';
  assistantMessageId: string;
  responseMessageId?: string;
  originToolCallId?: string;
  questionnaire: QuestionnairePayload;
  currentStepIndex: number;
  currentStep: QuestionStep;
  answersByStepId: Record<string, string>;
  draftTextByStepId: Record<string, string>;
  totalSteps: number;
  isLastStep: boolean;
}

export type ConversationExecutionPhase =
  | 'idle'
  | 'preparing'
  | 'overflow_recovery'
  | 'streaming'
  | 'persisting'
  | 'error';

/** Safe provider diagnosis for remote supervision. No provider-authored text. */
export interface ProviderFailure {
  category: 'authentication' | 'quota' | 'rate_limit' | 'unavailable' | 'context_limit' | 'invalid_request' | 'unknown';
  message: 'provider_authentication_required' | 'provider_quota_exceeded' | 'provider_rate_limited' | 'provider_unavailable' | 'provider_context_limit' | 'provider_invalid_request' | 'provider_failed';
  recovery: 'desktop_action' | 'retry_later' | 'review_before_retry';
}

export interface ConversationRuntimeState {
  providerFailure?: ProviderFailure | null;
  phase: ConversationExecutionPhase;
  sessionId: string | null;
  turnId?: string | null;
  assistantMessageId?: string | null;
  abortController?: AbortController | null;
  lastError?: string | null;
  lastErrorOrigin?: 'macro' | 'provider' | null;
  lastErrorDisplayTarget?: 'composer' | 'transcript' | null;
}

export type StandaloneTaskLaunchStep =
  | 'preparing_task'
  | 'creating_name'
  | 'creating_workspace'
  | 'preparing_project'
  | 'starting_agent';

export interface StandaloneTaskLaunchProgress {
  conversationId: string;
  taskId: string;
  userMessageId: string;
  sessionId: string;
  activeStep: StandaloneTaskLaunchStep;
  completedSteps: StandaloneTaskLaunchStep[];
  status: 'running' | 'completed' | 'error';
  error: string | null;
  canRetry: boolean;
}

// Conversation goal tracking and read-only goal audit

export type ConversationGoalStatus =
  | 'active_ready'
  | 'executor_running'
  | 'audit_pending'
  | 'auditing'
  | 'continuation_pending'
  | 'awaiting_user'
  | 'paused'
  | 'achieved'
  | 'error';

export type ConversationGoalOperationalStatus = Exclude<
  ConversationGoalStatus,
  'achieved'
>;

export type ConversationGoalVerdictKind = 'continue' | 'achieved' | 'needs_user' | 'cannot_progress';
export type ConversationGoalCriterionStatus = 'met' | 'unmet' | 'uncertain';

export interface ConversationGoalEvidence {
  source: string;
  finding: string;
}

export interface ConversationGoalCriterionResult {
  criterion: string;
  status: ConversationGoalCriterionStatus;
  evidence: ConversationGoalEvidence[];
}

export interface ConversationGoalVerdict {
  verdict: ConversationGoalVerdictKind;
  summary: string;
  criteria: ConversationGoalCriterionResult[];
  feedback: string;
  questionForUser: string | null;
  confidence: number;
}

export interface ConversationGoalRecord {
  conversationId: string;
  goalId: string;
  revision: number;
  status: ConversationGoalStatus;
  objective: string;
  successCriteria?: string[];
  providerId: string | null;
  modelId: string | null;
  reasoningEffort: ReasoningEffort | null;
  createdAt: string;
  updatedAt: string;
  lastAuditedAt: string | null;
  lastExecutorTurnAt: string | null;
  awaitingUserSinceAt: string | null;
  executorTurnCount: number;
  auditCount: number;
  continuationCount: number;
  latestVerdict: ConversationGoalVerdict | null;
  lastError: string | null;
}

export interface ConversationGoalAuditRecord {
  auditId: string;
  conversationId: string;
  goalId: string;
  goalRevision: number;
  executorTurnId: string;
  verdict: ConversationGoalVerdict;
  providerId: string | null;
  modelId: string | null;
  reasoningEffort: ReasoningEffort | null;
  createdAt: string;
  durationMs: number | null;
  evidenceCount: number;
}

export type ConversationGoalVerdictInput = ConversationGoalVerdict;

export interface CreateConversationGoalInput {
  conversationId: string;
  goalId: string;
  objective: string;
  providerId?: string | null;
  modelId?: string | null;
  reasoningEffort?: ReasoningEffort | null;
}

export interface UpdateConversationGoalStatusInput {
  conversationId: string;
  goalId: string;
  expectedRevision: number;
  status: ConversationGoalOperationalStatus;
  reason?: string | null;
  updatedAt?: string;
}

export interface RecordConversationGoalAuditInput {
  auditId: string;
  conversationId: string;
  goalId: string;
  expectedRevision: number;
  executorTurnId: string;
  verdict: ConversationGoalVerdictInput;
  providerId?: string | null;
  modelId?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  createdAt?: string;
  durationMs?: number | null;
}

export interface ChatMessage {
  /** Internal inactive-archive provenance. Lowers authority; never F admission. */
  has_restored_images?: boolean;
  portable_history?: {
    version: 1; importKey: string; manifest: string;
    ordinal?: string; sourceOrdinal?: string | null;
    displayDate?: string | null; inheritedFrom?: string | null;
  };
  id: string;
  turn_id?: string | null;
  task_id: string;
  conversation_id: string;
  role: MessageRole;
  content: string;
  timestamp: string;
  code_diff?: CodeDiff;
  choices?: AIChoice[];
  allow_free_response?: boolean;
  questionnaire?: QuestionnairePayload;
  questionnaire_response_summary?: QuestionnaireResponseSummary;
  tool_traces?: ToolTrace[];
  hidden_context?: string;
  provider_input_items?: unknown[];
  provider_turn_state?: ProviderTurnState;
  context_refs?: PersistedContextReference[];
  completion_reason?: ChatCompletionReason;
  generation_attempts?: GenerationAttempt[];
  persistence_state?: 'failed' | 'retrying';
  persistence_error?: string;
}

export interface ProviderReplayEnvelope {
  provider: string;
  protocol: string;
  conversationId: string;
  messageId: string;
  turnId?: string | null;
  modelId?: string | null;
  items: unknown[];
  validity?: 'valid' | 'invalid' | 'compacted';
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  description?: string;
  scope_mode: ConversationScopeMode;
  task_id: string | null;
  group_id?: string | null;
  project_id: string | null;
  provider_id?: string | null;
  model_id?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  last_message: string;
  message_count: number;
  updated_at: string;
  is_unread: boolean;
  is_pinned?: boolean;
}

export interface AIChoice {
  id: string;
  text: string;
}

export interface AppState {
  mode: AppMode;
  currentPlan: Plan | null;
  currentTask: Task | null;
  selectedProject: string | null;
}

export interface EditorState {
  code: string;
  language: string;
  readOnly: boolean;
}

export type CommitStatus = 'done' | 'planned' | 'in-progress';

export type AIProviderStatus = 'online' | 'offline' | 'degraded';

export interface AIProvider {
  id: string;
  name: string;
  status: AIProviderStatus;
  baseUrl?: string;
  isLocal?: boolean;
  isEnabled?: boolean;
  nativeToolCalling?: boolean;
}

export interface AIModel {
  id: string;
  name: string;
  provider_id: string;
  description?: string;
  capabilities?: string[];
  reasoningCapability?: ReasoningCapability;
  /** @deprecated Read reasoningCapability.reasoningEfforts. */
  reasoningEfforts?: ReasoningEffort[];
  /** @deprecated Read reasoningCapability.defaultReasoningEffort. */
  defaultReasoningEffort?: ReasoningEffort | null;
  owned_by?: string;
  pricing?: {
    prompt?: string;
    completion?: string;
    request?: string;
  };
  isFree?: boolean;
  isEnabled?: boolean;
  isManual?: boolean;
  nativeToolCalling?: boolean;
  contextWindowTokens?: number;
  inputLimitTokens?: number;
  outputLimitTokens?: number;
  contextWindowSource?: ModelContextLimitSource;
  contextLimitsUpdatedAt?: string;
  first_seen_at?: string;
  last_seen_at?: string;
  db_id?: string;
}

export interface ProviderConfig {
  id: string;
  name: string;
  providerType: string;
  baseUrl: string;
  hasStoredApiKey: boolean;
  apiKey?: string;
  apiKeyLoaded?: boolean;
  isEnabled: boolean;
  isLocal: boolean;
  nativeToolCalling?: boolean;
  authStatus?:
    | 'authenticated'
    | 'unauthenticated'
    | 'authorizing'
    | 'refreshing'
    | 'expired'
    | 'error'
    | 'connected'
    | 'login_required'
    | 'policy_blocked'
    | 'quota_or_auth_error';
  authSource?: string;
  planType?: string;
  accountLabel?: string;
  tokenExpiresAt?: string;
}

export interface ProviderSettings {
  providerId: string;
  filterFreeModels: boolean;
  copilotSendTimeoutMs?: number | null;
}

export type SpeechProviderType = 'openai-compatible' | 'deepgram';

export interface SpeechProviderConfig {
  id: string;
  name: string;
  providerType: SpeechProviderType;
  baseUrl: string;
  model: string;
  hasStoredApiKey: boolean;
  isEnabled: boolean;
  isLocal: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SpeechTranscriptionResult {
  text: string;
  language?: string | null;
  durationSeconds?: number | null;
}

export interface GitCommit {
  id: string;
  hash: string;
  message: string;
  author: string;
  date: string;
  status: CommitStatus;
  parent_ids?: string[];
  graph_depth?: number;
  is_branch_point?: boolean;
  task_id?: string;
}
