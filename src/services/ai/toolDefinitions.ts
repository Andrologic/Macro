import { isNativeToolAlias } from '../../shared/nativeToolAlias';
import type { WebSearchOptions } from '../webSearch';
import { isMacroToolCopilotBuiltInOverride, type JsonSchema, type MacroToolRegistryEntry, requireMacroToolRegistryEntry, toFunctionToolShape } from '../../shared/macroToolRegistry';
import { demoWorkflowJourney } from '../operateWorkspace';
import { toMCPFunctionToolShape } from '../mcp';
import { allowedMcpTools, mcpDiscoveryToolShapes, shouldDiscoverMcpTools } from '../mcp/toolDiscovery';
import type { MCPTool } from '../../types';

// Tool definitions for the LLM
export const WEB_SEARCH_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('web_search'));
export const WEB_FETCH_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('web_fetch'));
export const QUESTION_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('question'));
const REQUEST_SECRET_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('request_secret'));
export const CONFIG_LIST_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('config_list'));
export const CONFIG_GET_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('config_get'));
export const CONFIG_VALIDATE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('config_validate'));
export const CONFIG_PATCH_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('config_patch'));
export const MAX_SKILL_TOOL_ENUM_IDS = 120;
export const MARK_SOURCE_PASSAGE_TOOL = toFunctionToolShape(
  requireMacroToolRegistryEntry('mark_source_passage')
);
export const READ_SOURCES_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('read_sources'));
export const EDIT_SOURCE_PASSAGE_TOOL = toFunctionToolShape(
  requireMacroToolRegistryEntry('edit_source_passage')
);
export const READ_FILE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('read_file'));
export const LIST_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('list'));
export const READ_WORKSPACE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('read'));
export const WRITE_WORKSPACE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('write'));
export const EDIT_WORKSPACE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('edit'));
export const APPLY_PATCH_WORKSPACE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('apply_patch'));
export const AST_GREP_WORKSPACE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('ast_grep'));
export const DELETE_WORKSPACE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('delete'));
export const GLOB_WORKSPACE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('glob'));
export const GREP_WORKSPACE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('grep'));
export const GIT_STATUS_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_status'));
export const GIT_LOG_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_log'));
export const GIT_BRANCH_LIST_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_branch_list'));
export const GIT_DIFF_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_diff'));
export const GIT_GET_TREE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_get_tree'));
export const GIT_ADD_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_add'));
export const GIT_COMMIT_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_commit'));
export const GIT_CHECKOUT_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_checkout'));
export const GIT_MERGE_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_merge'));
export const GIT_RESET_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_reset'));
export const GIT_STASH_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('git_stash'));
export const TERMINAL_CREATE_SESSION_TOOL = toFunctionToolShape(
  requireMacroToolRegistryEntry('terminal_create_session')
);
export const TERMINAL_RUN_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('terminal_run'));
export const TERMINAL_READ_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('terminal_read'));
export const TERMINAL_KILL_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('terminal_kill'));
const agsdlToolShape = (id: 'agsdl_get' | 'agsdl_update', project = false) => {
  const entry = requireMacroToolRegistryEntry(id);
  const schema = entry.parameters;
  if (demoWorkflowJourney || !('type' in schema) || schema.type !== 'object') return toFunctionToolShape(entry);

  const { plan_id: _plan, target_branch: _branch, blueprint_id: blueprintId, ...properties } = schema.properties ?? {};
  const read = id === 'agsdl_get';
  const required = read ? [] : ['blueprint_id', 'expected_revision'];
  if (project) {
    const { path, file_path, offset, cursor, expected_revision, file_operations, macro_settings } = properties;
    return toFunctionToolShape({ ...entry,
      description: read
        ? 'Read the project attached to this conversation. Start with files or guide. To continue a page, pass the returned revision and pagination value.'
        : 'Save an ordered file_operations batch, macro_settings, or both in the calling project. Pass the blueprint_id and revision from agsdl_get as blueprint_id and expected_revision.',
      parameters: { type: 'object', required, properties: read ? {
        section: { type: 'string', enum: ['files', 'file', 'guide', 'project_settings', 'project_diagnostics', 'models', 'source'], description: 'Defaults to files. File reads require file_path. Source is a read-only projection; use path for an optional JSON pointer.' },
        path, file_path, offset, cursor, expected_revision,
        limit: { type: 'number', description: 'Omit or pass zero for the default. A positive integer caps file entries for files, or UTF-8 bytes for text sections.' },
      } : { blueprint_id: blueprintId, expected_revision, file_operations, macro_settings } },
    });
  }
  return toFunctionToolShape({ ...entry, parameters: {
    ...schema,
    properties: read ? properties : { blueprint_id: blueprintId, ...properties },
    required,
  } });
};
export const AGSDL_GET_TOOL = agsdlToolShape('agsdl_get');
export const AGSDL_UPDATE_TOOL = agsdlToolShape('agsdl_update');
export const GET_TASK_TODOS_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('task_todo_get'));
export const UPDATE_TASK_TODOS_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('task_todo_update'));
export const LIST_TASK_ARTIFACTS_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('task_artifact_list'));
export const GET_TASK_ARTIFACT_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('task_artifact_get'));
export const PUT_TASK_ARTIFACT_TOOL = toFunctionToolShape(requireMacroToolRegistryEntry('task_artifact_put'));
export const cloneJsonSchema = (schema: JsonSchema): JsonSchema =>
  JSON.parse(JSON.stringify(schema)) as JsonSchema;

export const buildSkillToolShape = (
  toolId: 'skill_activate' | 'skill_read_resource' | 'skill_run_script',
  skillIds: string[],
): unknown => {
  const entry = requireMacroToolRegistryEntry(toolId);
  const parameters = cloneJsonSchema(entry.parameters);
  if (
    skillIds.length > 0 &&
    skillIds.length <= MAX_SKILL_TOOL_ENUM_IDS &&
    'type' in parameters &&
    parameters.type === 'object'
  ) {
    const skillIdSchema = parameters.properties?.skill_id;
    if (skillIdSchema && 'type' in skillIdSchema && skillIdSchema.type === 'string') {
      parameters.properties = {
        ...parameters.properties,
        skill_id: {
          ...skillIdSchema,
          enum: skillIds,
        },
      };
    }
  }

  return toFunctionToolShape({
    ...entry,
    parameters,
  } satisfies MacroToolRegistryEntry);
};

/**
 * Send a streaming chat completion request
 */
export const collectAllowedTools = (params: {
  allowedTools: Set<string>;
  enableWebSearch: boolean;
  enableWebFetch: boolean;
  webSearchOptions?: WebSearchOptions;
  mcpTools?: MCPTool[];
  skillToolIds?: string[];
  runnableSkillToolIds?: string[];
  architectProject?: boolean;
}): unknown[] => {
  const {
    allowedTools,
    enableWebSearch,
    enableWebFetch,
    webSearchOptions,
    mcpTools,
    skillToolIds = [],
    runnableSkillToolIds = [],
  } = params;
  const tools: unknown[] = [];

  if (allowedTools.has('list')) tools.push(LIST_TOOL);
  if (allowedTools.has('read')) tools.push(READ_WORKSPACE_TOOL);
  if (allowedTools.has('write')) tools.push(WRITE_WORKSPACE_TOOL);
  if (allowedTools.has('edit')) tools.push(EDIT_WORKSPACE_TOOL);
  if (allowedTools.has('apply_patch')) tools.push(APPLY_PATCH_WORKSPACE_TOOL);
  if (allowedTools.has('ast_grep')) tools.push(AST_GREP_WORKSPACE_TOOL);
  if (allowedTools.has('delete')) tools.push(DELETE_WORKSPACE_TOOL);
  if (allowedTools.has('glob')) tools.push(GLOB_WORKSPACE_TOOL);
  if (allowedTools.has('grep')) tools.push(GREP_WORKSPACE_TOOL);
  if (allowedTools.has('question')) tools.push(QUESTION_TOOL);
  if (allowedTools.has('request_secret')) tools.push(REQUEST_SECRET_TOOL);
  if (allowedTools.has('config_list')) tools.push(CONFIG_LIST_TOOL);
  if (allowedTools.has('config_get')) tools.push(CONFIG_GET_TOOL);
  if (allowedTools.has('config_validate')) tools.push(CONFIG_VALIDATE_TOOL);
  if (allowedTools.has('config_patch')) tools.push(CONFIG_PATCH_TOOL);
  if (allowedTools.has('skill_activate') && skillToolIds.length > 0) {
    tools.push(buildSkillToolShape('skill_activate', skillToolIds));
  }
  if (allowedTools.has('skill_read_resource') && skillToolIds.length > 0) {
    tools.push(buildSkillToolShape('skill_read_resource', skillToolIds));
  }
  if (allowedTools.has('skill_run_script') && runnableSkillToolIds.length > 0) {
    tools.push(buildSkillToolShape('skill_run_script', runnableSkillToolIds));
  }
  if (allowedTools.has('read_file')) tools.push(READ_FILE_TOOL);
  if (allowedTools.has('mark_source_passage')) tools.push(MARK_SOURCE_PASSAGE_TOOL);
  if (allowedTools.has('read_sources')) tools.push(READ_SOURCES_TOOL);
  if (allowedTools.has('edit_source_passage')) tools.push(EDIT_SOURCE_PASSAGE_TOOL);
  if (allowedTools.has('git_status')) tools.push(GIT_STATUS_TOOL);
  if (allowedTools.has('git_diff')) tools.push(GIT_DIFF_TOOL);
  if (allowedTools.has('git_log')) tools.push(GIT_LOG_TOOL);
  if (allowedTools.has('git_branch_list')) tools.push(GIT_BRANCH_LIST_TOOL);
  if (allowedTools.has('git_checkout')) tools.push(GIT_CHECKOUT_TOOL);
  if (allowedTools.has('git_commit')) tools.push(GIT_COMMIT_TOOL);
  if (allowedTools.has('git_add')) tools.push(GIT_ADD_TOOL);
  if (allowedTools.has('git_reset')) tools.push(GIT_RESET_TOOL);
  if (allowedTools.has('git_merge')) tools.push(GIT_MERGE_TOOL);
  if (allowedTools.has('git_stash')) tools.push(GIT_STASH_TOOL);
  if (allowedTools.has('git_get_tree')) tools.push(GIT_GET_TREE_TOOL);
  if (allowedTools.has('terminal_create_session')) tools.push(TERMINAL_CREATE_SESSION_TOOL);
  if (allowedTools.has('terminal_run')) tools.push(TERMINAL_RUN_TOOL);
  if (allowedTools.has('terminal_read')) tools.push(TERMINAL_READ_TOOL);
  if (allowedTools.has('terminal_kill')) tools.push(TERMINAL_KILL_TOOL);
  if (
    allowedTools.has('web_search') &&
    enableWebSearch &&
    (webSearchOptions?.configured ||
      webSearchOptions?.tavilyApiKey ||
      webSearchOptions?.braveApiKey)
  ) {
    tools.push(WEB_SEARCH_TOOL);
  }
  if (allowedTools.has('web_fetch') && enableWebFetch) tools.push(WEB_FETCH_TOOL);
  if (allowedTools.has('agsdl_get')) tools.push(params.architectProject ? agsdlToolShape('agsdl_get', true) : AGSDL_GET_TOOL);
  if (allowedTools.has('agsdl_update')) tools.push(params.architectProject ? agsdlToolShape('agsdl_update', true) : AGSDL_UPDATE_TOOL);
  for (const id of ['agsdl_save_version', 'agsdl_download'] as const) {
    if (allowedTools.has(id)) tools.push(toFunctionToolShape(requireMacroToolRegistryEntry(id)));
  }
  if (allowedTools.has('task_todo_get')) tools.push(GET_TASK_TODOS_TOOL);
  if (allowedTools.has('task_todo_update')) tools.push(UPDATE_TASK_TODOS_TOOL);
  if (allowedTools.has('task_artifact_list')) tools.push(LIST_TASK_ARTIFACTS_TOOL);
  if (allowedTools.has('task_artifact_get')) tools.push(GET_TASK_ARTIFACT_TOOL);
  if (allowedTools.has('task_artifact_put')) tools.push(PUT_TASK_ARTIFACT_TOOL);
  if (shouldDiscoverMcpTools(allowedTools, mcpTools ?? [])) {
    tools.push(...mcpDiscoveryToolShapes);
  } else {
    allowedMcpTools(allowedTools, mcpTools ?? []).forEach(tool => tools.push(toMCPFunctionToolShape(tool)));
  }

  return tools;
};

export const getFunctionToolName = (tool: unknown): string | null => {
  if (!tool || typeof tool !== 'object') {
    return null;
  }

  const functionValue = (tool as { function?: { name?: unknown } }).function;
  return typeof functionValue?.name === 'string' ? functionValue.name : null;
};

export const withCopilotBuiltInToolOverrides = (tools: unknown[]): unknown[] =>
  tools.map((tool) => {
    const toolName = getFunctionToolName(tool);
    if (
      !toolName ||
      !isMacroToolCopilotBuiltInOverride(toolName) ||
      !tool ||
      typeof tool !== 'object'
    ) {
      return tool;
    }

    return {
      ...(tool as Record<string, unknown>),
      overridesBuiltInTool: true,
    };
  });

export const normalizeNativeProviderTools = (
  tools: unknown[],
  providerType: string,
): unknown[] =>
  providerType.trim().toLowerCase() === 'copilot'
    ? withCopilotBuiltInToolOverrides(tools)
    : tools;

/** Publication is consumed by the authenticated host before ordinary argument parsing. */
export const NATIVE_PUBLICATION_TOOL_ID = 'macro_agsdl_publish';
export function buildNativePublicationTool(choices: readonly string[]): unknown {
  if (choices.some(choice => !choice) || new Set(choices).size !== choices.length) {
    throw new Error('Captured publication choices are invalid.');
  }
  return {
    type: 'function',
    function: {
      name: NATIVE_PUBLICATION_TOOL_ID,
      description: 'Publish declared inline results and the selected decision for this activation. Visible assistant text is collected separately.',
      parameters: {
        type: 'object',
        properties: {
          results: { type: 'object', description: 'Named AgSDL inline Content Source values, as declared by the Agent interface.' },
          ...(choices.length ? { choice: { type: 'string', enum: [...choices] } } : {}),
        },
        required: choices.length ? ['choice'] : [],
        additionalProperties: false,
      },
    },
  };
}

/** Presentation only. The native dispatcher still checks the captured binding and scope. */
export function buildNativeAliasedTools(
  aliases: readonly { readonly name: string; readonly toolId: string }[],
  allowedCanonicalIds: ReadonlySet<string>,
): { tools: unknown[]; names: Set<string>; schemas: Map<string, JsonSchema> } {
  const names = new Set<string>();
  const schemas = new Map<string, JsonSchema>();
  const tools = aliases.map(({ name, toolId }) => {
    if (!isNativeToolAlias(name) || name === NATIVE_PUBLICATION_TOOL_ID || names.has(name)) {
      throw new Error('Captured tool alias is unsupported by the transport, reserved or ambiguous.');
    }
    if (!allowedCanonicalIds.has(toolId)) throw new Error('Captured tool alias exceeds the admitted catalogue.');
    const entry = requireMacroToolRegistryEntry(toolId);
    names.add(name);
    schemas.set(name, cloneJsonSchema(entry.parameters));
    // Use the same schema conversion as ordinary Macro tools. Only the model-facing name changes.
    return toFunctionToolShape({ ...entry, id: name });
  });
  return { tools, names, schemas };
}
