import { TOOL_OUTPUT_LIMITS } from "./toolOutputLimits";

export type JsonSchema =
  | {
      type: "object";
      properties?: Record<string, JsonSchema>;
      required?: string[];
      description?: string;
      enum?: string[];
      minLength?: number;
      allowEmpty?: boolean;
      items?: JsonSchema;
      additionalProperties?: JsonSchema | boolean;
    }
  | {
      type: "array";
      items: JsonSchema;
      description?: string;
    }
  | {
      type: "string" | "number" | "boolean";
      description?: string;
      enum?: string[];
      minLength?: number;
      allowEmpty?: boolean;
    }
  | {
      description?: string;
    };

export interface MacroToolRegistryEntry {
  id: string;
  description: string;
  parameters: JsonSchema;
  copilot?: {
    overridesBuiltInTool?: boolean;
  };
}

const COPILOT_SUPPORTED_TOOL_ID_SET = new Set([
  "question",
  "request_secret",
  "read_file",
  "web_fetch",
  "list",
  "read",
  "write",
  "edit",
  "delete",
  "apply_patch",
  "glob",
  "grep",
  "ast_grep",
  "git_status",
  "git_log",
  "git_branch_list",
  "git_diff",
  "git_get_tree",
  "git_add",
  "git_commit",
  "git_checkout",
  "git_merge",
  "git_reset",
  "git_stash",
  "terminal_create_session",
  "terminal_run",
  "terminal_read",
  "terminal_kill",
  "agsdl_get",
  "agsdl_update",
  "agsdl_save_version",
  "agsdl_download",
]);

const objectTool = (
  id: string,
  description: string,
  parameters: JsonSchema,
): MacroToolRegistryEntry => ({
  id,
  description,
  parameters,
});

const copilotBuiltInOverrideTool = (
  id: string,
  description: string,
  parameters: JsonSchema,
): MacroToolRegistryEntry => ({
  ...objectTool(id, description, parameters),
  copilot: {
    overridesBuiltInTool: true,
  },
});

/**
 * Header names a Chat secret request may fill: names made to carry an API key or
 * token. Any other name could land in tracing or routing logs. Keep in sync with
 * `SECRET_HEADERS` in `src-tauri/src/commands/mcp/private_call.rs`.
 */
export const SECRET_REQUEST_HEADERS = [
  "X-Api-Key", "Api-Key", "Apikey", "X-Api-Token", "X-Auth-Token", "X-Access-Token", "X-Token",
  "Private-Token", "X-Goog-Api-Key", "Ocp-Apim-Subscription-Key",
] as const;

export const MACRO_TOOL_REGISTRY = [
  copilotBuiltInOverrideTool("web_fetch", "Fetch and read the content of a specific URL.", {
    type: "object",
    properties: {
      url: {
        type: "string",
        minLength: 1,
        description: "URL to fetch and read",
      },
    },
    required: ["url"],
  }),
  objectTool(
    "request_secret",
    "Ask the user for private values only they know, such as a password, API key, access token or PIN. Macro shows a private card with one single-line input per field, states where the values will go, and uses them only for the destination declared here. The values never enter the conversation. Never ask the user to paste a secret into the conversation. Destination mcp_call: run one tool on an enabled HTTPS MCP server with exactly one masked field, sent as a Bearer token (default) or in a named header such as X-Api-Key. Header values accept unaccented visible characters only; a named header also allows inner spaces. Only header names made for keys and tokens are accepted (see delivery.name). Supply the configured server ID and exact MCP tool name; you can inspect the tools configuration with config_get when available. For reads, optionally name a top-level string field in structuredContent and list its expected values; Macro returns a matching choice or a generic completion status. Destination store: save each field in Macro's vault under a macro-secret:// reference the configuration already declares, replacing any saved value. Accepted references are the ones an MCP server uses in its env, headers or OAuth clientSecretRef, such as macro-secret://mcp-env/<server>/<KEY>. Values may contain any characters on one line, except values later sent in an HTTP header, which follow the header rule above. Use store for passwords and passphrases a configured MCP server needs; to add a new reference, change the configuration first.",
    {
      type: "object",
      properties: {
        reason: { type: "string", minLength: 1, description: "A short, plain-language explanation of why the values are needed, shown to the user. At most 500 characters." },
        fields: {
          type: "array",
          description: "One to eight values to ask for, in display order.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1, description: "Uppercase identifier such as API_KEY or PASSWORD, unique in the request." },
              label: { type: "string", minLength: 1, description: "Short label shown above the input, in the user's language." },
              placeholder: { type: "string", description: "Optional example or hint shown in the empty input." },
              secret: { type: "boolean", description: "Mask the input. Defaults to true; set false only for non-secret values such as an email address." },
            },
            required: ["name", "label"],
            additionalProperties: false,
          },
        },
        url: { type: "string", description: "Optional https page where the user can sign in or create the value. Macro offers to open it in the browser." },
        destination: {
          type: "object",
          description: "Where Macro sends the values. Fixed before the user answers.",
          properties: {
            kind: {
              type: "string",
              enum: ["mcp_call", "store"],
              description: "mcp_call takes server_id, tool_name, arguments and optionally delivery and result_selection. store takes only secret_refs. Properties of the other kind are refused.",
            },
            server_id: { type: "string", minLength: 1, description: "mcp_call: configured MCP server ID." },
            tool_name: { type: "string", minLength: 1, description: "mcp_call: exact MCP tool name." },
            arguments: { type: "object", additionalProperties: true, description: "mcp_call: tool arguments." },
            secret_refs: {
              type: "object",
              description: "store: maps every field name to its own macro-secret:// reference.",
              additionalProperties: { type: "string" },
            },
            delivery: {
              type: "object",
              description: "How the masked value reaches the server. Defaults to a Bearer token.",
              properties: {
                kind: { type: "string", enum: ["bearer", "header"] },
                name: { type: "string", enum: [...SECRET_REQUEST_HEADERS], description: "Header name when kind is header. Pick the one the server documents." },
              },
              required: ["kind"],
              additionalProperties: false,
            },
            result_selection: {
              type: "object",
              description: "Optional bounded result for reads. Only one of the values listed before the call can be returned.",
              properties: {
                field: { type: "string", minLength: 1, description: "Top-level string field, at most 64 bytes." },
                choices: { type: "array", description: "Two to eight distinct choices, at most 64 bytes each.", items: { type: "string", minLength: 1 } },
              },
              required: ["field", "choices"],
              additionalProperties: false,
            },
          },
          required: ["kind"],
          additionalProperties: false,
        },
      },
      required: ["reason", "fields", "destination"],
    },
  ),
  objectTool(
    "question",
    "Ask the user for a blocking structured clarification. Use at most one question tool call per assistant turn, and include 1 to 5 sequential questions with exactly 3 suggested choices each.",
    {
      type: "object",
      properties: {
        intro: {
          type: "string",
          description:
            "Optional short intro shown above the questionnaire in the chat footer.",
        },
        questions: {
          type: "array",
          description:
            "Sequential questions to ask the user. Each question must provide exactly 3 suggested choices.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "Stable identifier for this question.",
              },
              prompt: {
                type: "string",
                description: "Question text shown to the user.",
              },
              choices: {
                type: "array",
                description:
                  "Exactly 3 suggested answers ordered by preference.",
                items: {
                  type: "string",
                },
              },
              free_text_placeholder: {
                type: "string",
                description:
                  "Optional placeholder for the inline free-text answer field.",
              },
            },
            required: ["id", "prompt", "choices"],
          },
        },
      },
      required: ["questions"],
    },
  ),
  objectTool(
    "config_list",
    "List Macro configuration documents and effective values. Secret values are never included.",
    {
      type: "object",
      properties: {
        project_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional project ids whose effective configuration should be included.",
        },
      },
    },
  ),
  objectTool(
    "config_get",
    "Read one sparse Macro JSON configuration document, including its ETag and diagnostics.",
    {
      type: "object",
      properties: {
        document: {
          type: "string",
          enum: ["runtime", "settings", "agents", "providers", "tools", "skills", "git"],
        },
        scope: { type: "string", enum: ["user", "project"] },
        project_id: { type: "string" },
      },
      required: ["document"],
    },
  ),
  objectTool(
    "config_validate",
    "Validate a complete Macro configuration document without writing it.",
    {
      type: "object",
      properties: {
        document: {
          type: "string",
          enum: ["runtime", "settings", "agents", "providers", "tools", "skills", "git"],
        },
        scope: { type: "string", enum: ["user", "project"] },
        project_id: { type: "string" },
        value: {
          type: "object",
          description: "Complete JSON document to validate.",
        },
      },
      required: ["document", "value"],
    },
  ),
  objectTool(
    "config_patch",
    "Apply an RFC 6902 JSON Patch to a Macro configuration document. Supply the latest ETag from config_get. Sensitive changes remain pending until the user explicitly approves them.",
    {
      type: "object",
      properties: {
        document: {
          type: "string",
          enum: ["runtime", "settings", "agents", "providers", "tools", "skills", "git"],
        },
        scope: { type: "string", enum: ["user", "project"] },
        project_id: { type: "string" },
        expected_etag: { type: "string" },
        patch: {
          type: "array",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["add", "remove", "replace", "move", "copy", "test"] },
              path: { type: "string" },
              from: { type: "string" },
              value: {},
            },
            required: ["op", "path"],
          },
        },
      },
      required: ["document", "expected_etag", "patch"],
    },
  ),
  objectTool(
    "skill_activate",
    "Load the full instructions for an enabled Macro skill. Use this when the user's task matches a listed skill or the user explicitly references a skill with $skill-name.",
    {
      type: "object",
      properties: {
        skill_id: {
          type: "string",
          description: "Exact skill id from the available Macro skills catalog.",
        },
      },
      required: ["skill_id"],
    },
  ),
  objectTool(
    "skill_read_resource",
    "Read a text resource bundled with an enabled Macro skill. Only references/ and assets/ paths are allowed.",
    {
      type: "object",
      properties: {
        skill_id: {
          type: "string",
          description: "Exact skill id from the available Macro skills catalog.",
        },
        path: {
          type: "string",
          description: "Relative path under references/ or assets/.",
        },
      },
      required: ["skill_id", "path"],
    },
  ),
  objectTool(
    "skill_run_script",
    "Run a script bundled with an enabled Macro skill. This requires script access enabled for that skill and may require user approval.",
    {
      type: "object",
      properties: {
        skill_id: {
          type: "string",
          description: "Exact skill id from the available Macro skills catalog.",
        },
        script_path: {
          type: "string",
          description: "Relative path under scripts/.",
        },
        args: {
          type: "array",
          description: "String command-line arguments to pass to the script.",
          items: { type: "string" },
        },
        timeout_ms: {
          type: "number",
          description: "Optional timeout in milliseconds, capped by Macro.",
        },
        allow_workspace: {
          type: "boolean",
          description: "Set true only when the script must run with the current workspace as cwd.",
        },
      },
      required: ["skill_id", "script_path"],
    },
  ),
  copilotBuiltInOverrideTool(
    "read_file",
    "Read a bounded, line-numbered page from a file already attached to the conversation context. The response includes explicit truncation metadata and next_cursor when more content remains.",
    {
      type: "object",
      properties: {
        file: {
          type: "string",
          minLength: 1,
          description: "File name/path/source to read (example: hotas.pr0).",
        },
        extract_text: {
          type: "boolean",
          description:
            "Optional hint to request text extraction for binary-like formats (e.g. .docx).",
        },
        start_line: {
          type: "number",
          description: "Optional 1-based start line.",
        },
        end_line: { type: "number", description: "Optional 1-based end line." },
        max_lines: {
          type: "number",
          description: `Maximum lines in this page (default ${TOOL_OUTPUT_LIMITS.read.defaultLines}, hard maximum ${TOOL_OUTPUT_LIMITS.read.maxLines}).`,
        },
        cursor: {
          type: "string",
          description:
            "Opaque next_cursor returned by the previous read_file page. Do not combine it with start_line; it is valid only for the same attached content.",
        },
        raw: {
          type: "boolean",
          description:
            "Return a byte-bounded raw UTF-8 page instead of line-numbered content. Use this to recover long single-line tool artifacts without column truncation.",
        },
        start_byte: {
          type: "number",
          description:
            "Optional zero-based byte offset for raw=true. Do not combine with cursor.",
        },
        max_bytes: {
          type: "number",
          description: `Maximum UTF-8 bytes for raw=true (default and hard maximum ${TOOL_OUTPUT_LIMITS.read.rawMaxBytes}) so the complete tool response stays below the shared spill threshold.`,
        },
      },
      required: ["file"],
    },
  ),
  copilotBuiltInOverrideTool(
    "list",
    `List files and directories under a path in the local workspace. Results are sorted, bounded, resumable with next_cursor, cancellable, and limited to ${TOOL_OUTPUT_LIMITS.list.timeoutMs / 1_000} seconds. Narrow the path or recursion depth after a timeout. In a group, the visible root can be virtual and contain only project mounts such as api/ or web/.`,
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Directory path to list. Defaults to the current execution workspace root for this conversation.",
        },
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        recursive: {
          type: "boolean",
          description: "Whether to list recursively. Defaults to false.",
        },
        include_hidden: {
          type: "boolean",
          description: "Include hidden files/folders.",
        },
        max_depth: {
          type: "number",
          description: "Maximum recursion depth when recursive=true.",
        },
        limit: {
          type: "number",
          description: `Maximum entries in this page (default ${TOOL_OUTPUT_LIMITS.list.defaultResults}, hard maximum ${TOOL_OUTPUT_LIMITS.list.maxResults}).`,
        },
        cursor: {
          type: "string",
          description:
            "Opaque next_cursor returned by the previous list page. It is valid only for the same path and options.",
        },
      },
      required: [],
    },
  ),
  copilotBuiltInOverrideTool(
    "read",
    `Read a bounded, line-numbered page from a file in the local execution workspace. The response includes a SHA-256 revision, explicit truncation metadata, and next_cursor when more content remains. Reads are cancellable and limited to ${TOOL_OUTPUT_LIMITS.read.timeoutMs / 1_000} seconds. In a virtual group root, prefer paths like api/src/server.ts or pass project_id.`,
    {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Path of the file to read." },
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        start_line: {
          type: "number",
          description: "Optional 1-based start line.",
        },
        end_line: { type: "number", description: "Optional 1-based end line." },
        max_lines: {
          type: "number",
          description: `Maximum lines in this page (default ${TOOL_OUTPUT_LIMITS.read.defaultLines}, hard maximum ${TOOL_OUTPUT_LIMITS.read.maxLines}).`,
        },
        cursor: {
          type: "string",
          description:
            "Opaque next_cursor returned by the previous read page. Do not combine it with start_line; it is valid only for the same file.",
        },
      },
      required: ["path"],
    },
  ),
  copilotBuiltInOverrideTool(
    "write",
    "Create or overwrite a file in the current execution workspace with full content. In a virtual group root, pass project_id or use a mount-prefixed path such as api/src/server.ts.",
    {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Path of the file to write." },
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        content: {
          type: "string",
          allowEmpty: true,
          description: "Final file content.",
        },
        create_dirs: {
          type: "boolean",
          description: "Create missing parent directories.",
        },
        expected_revision: {
          type: "string",
          description:
            'Optional SHA-256 revision returned by read. When provided, refuse the write if the file changed or no current revision is available. Use "absent" to require that a new file does not already exist.',
        },
      },
      required: ["path", "content"],
    },
  ),
  copilotBuiltInOverrideTool(
    "edit",
    "Edit a file in the current execution workspace by replacing exact text. In a virtual group root, pass project_id or use a mount-prefixed path such as api/src/server.ts.",
    {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Path of the file to edit." },
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        old_text: { type: "string", minLength: 1, description: "Exact text to replace." },
        new_text: {
          type: "string",
          allowEmpty: true,
          description: "Replacement text.",
        },
        replace_all: {
          type: "boolean",
          description:
            "Replace all matches. By default, the edit succeeds only when old_text matches exactly once.",
        },
        expected_revision: {
          type: "string",
          description:
            "Optional SHA-256 revision returned by read. When provided, refuse the edit if the file changed or no current revision is available.",
        },
      },
      required: ["path", "old_text", "new_text"],
    },
  ),
  copilotBuiltInOverrideTool(
    "delete",
    "Delete a file in the current execution workspace. In a virtual group root, pass project_id or use a mount-prefixed path such as api/src/server.ts. This tool only supports files, not directories.",
    {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Path of the file to delete." },
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        expected_revision: {
          type: "string",
          description:
            "Optional SHA-256 revision returned by read. When provided, refuse the delete if the file changed or no current revision is available.",
        },
      },
      required: ["path"],
    },
  ),
  copilotBuiltInOverrideTool(
    "apply_patch",
    "Apply an atomic multi-file patch in the current execution workspace. Use the Macro patch format: *** Begin Patch, then one or more file sections using *** Add File:, *** Update File:, or *** Delete File:, then *** End Patch. Prefer this for coordinated edits and keep paths relative to the execution workspace.",
    {
      type: "object",
      properties: {
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        patch_text: {
          type: "string",
          minLength: 1,
          description:
            "Patch text in Macro apply_patch format with add/update/delete file sections.",
        },
        expected_revisions: {
          type: "object",
          description:
            'Optional map from normalized patch paths to SHA-256 revisions returned by read. Every provided revision is validated before the first file is changed; Add File paths are automatically guarded as "absent".',
          additionalProperties: {
            type: "string",
            description: "Expected SHA-256 revision for this patch path.",
          },
        },
      },
      required: ["patch_text"],
    },
  ),
  copilotBuiltInOverrideTool(
    "glob",
    `Find files in the current execution workspace matching a glob pattern. Results are sorted, bounded, resumable with next_cursor, cancellable, and limited to ${TOOL_OUTPUT_LIMITS.glob.timeoutMs / 1_000} seconds. Narrow the pattern after a timeout. In a virtual group root, results are returned as mountName/path such as api/src/server.ts.`,
    {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1, description: "Glob pattern." },
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        include_hidden: {
          type: "boolean",
          description: "Include hidden files/folders.",
        },
        limit: {
          type: "number",
          description: `Maximum paths in this page (default ${TOOL_OUTPUT_LIMITS.glob.defaultResults}, hard maximum ${TOOL_OUTPUT_LIMITS.glob.maxResults}).`,
        },
        cursor: {
          type: "string",
          description:
            "Opaque next_cursor returned by the previous glob page. It is valid only for the same pattern and options.",
        },
      },
      required: ["pattern"],
    },
  ),
  copilotBuiltInOverrideTool(
    "grep",
    `Search text in files under the current execution workspace. Results are bounded, long matching lines are clipped explicitly, binary and oversized files are skipped explicitly, and next_cursor resumes the same query. Searches are cancellable and limited to ${TOOL_OUTPUT_LIMITS.grep.timeoutMs / 1_000} seconds; narrow the path, query, or include_pattern after a timeout. In a virtual group root, results are returned as mountName/path such as api/src/server.ts.`,
    {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, description: "Text or regex to search for." },
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        is_regexp: {
          type: "boolean",
          description: "Treat query as regex when true.",
        },
        include_pattern: {
          type: "string",
          description: "Optional file glob filter.",
        },
        include_hidden: {
          type: "boolean",
          description: "Include hidden files/folders.",
        },
        max_results: {
          type: "number",
          description:
            "Deprecated alias for limit. Maximum result rows to return.",
        },
        limit: {
          type: "number",
          description: `Maximum matches in this page (default ${TOOL_OUTPUT_LIMITS.grep.defaultResults}, hard maximum ${TOOL_OUTPUT_LIMITS.grep.maxResults}).`,
        },
        cursor: {
          type: "string",
          description:
            "Opaque next_cursor returned by the previous grep page. It is valid only for the same query and options.",
        },
      },
      required: ["query"],
    },
  ),
  objectTool(
    "ast_grep",
    `Search source code structurally with ast-grep patterns and metavariables such as $NAME and $$$ARGS. Results are sorted, bounded, resumable, cancellable, and limited to ${TOOL_OUTPUT_LIMITS.ast.timeoutMs / 1_000} seconds. Unsupported, binary, and oversized files are reported explicitly. Use grep for plain text and ast_grep when syntax matters.`,
    {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          minLength: 1,
          description:
            `Structural ast-grep pattern up to ${TOOL_OUTPUT_LIMITS.ast.maxPatternBytes} bytes, for example console.log($$$ARGS) or const $NAME = ($$$ARGS) => $BODY.`,
        },
        path: {
          type: "string",
          description:
            "Optional file or directory to search. Defaults to the current execution workspace root; mount-prefixed paths are supported in virtual groups.",
        },
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        language: {
          type: "string",
          description:
            "Optional language name or alias such as ts, tsx, js, rs, py, go, java, or yaml. Otherwise inferred per file extension.",
        },
        strictness: {
          type: "string",
          enum: ["smart", "cst", "ast", "relaxed", "signature", "template"],
          description: "Pattern matching strictness. Defaults to smart.",
        },
        include_pattern: {
          type: "string",
          description: "Optional file glob filter inside the selected path.",
        },
        include_hidden: {
          type: "boolean",
          description: "Include hidden files and folders.",
        },
        include_meta: {
          type: "boolean",
          description:
            "Include bounded metavariable captures for each match. Defaults to false.",
        },
        limit: {
          type: "number",
          description: `Maximum matches in this page (default ${TOOL_OUTPUT_LIMITS.ast.defaultResults}, hard maximum ${TOOL_OUTPUT_LIMITS.ast.maxResults}).`,
        },
        cursor: {
          type: "string",
          description:
            "Opaque next_cursor returned by the previous ast_grep page. It is valid only for the same pattern, path, language, and options.",
        },
      },
      required: ["pattern"],
    },
  ),
  objectTool(
    "git_status",
    "Get git status for exactly one project Git repository context. There is no git status at the virtual group root.",
    {
      type: "object",
      properties: {
        project_id: {
          type: "string",
          description:
            "Optional project identifier when you want to force which project to use.",
        },
        repo_path: {
          type: "string",
          description:
            "Optional repository path override. In a virtual global root, you can use mount-prefixed values such as api or api/src.",
        },
        limit: {
          type: "number",
          description: `Maximum changed-file entries per page. Defaults to ${TOOL_OUTPUT_LIMITS.git.statusDefaultResults} and is capped at ${TOOL_OUTPUT_LIMITS.git.statusMaxResults}.`,
        },
        cursor: {
          type: "string",
          description:
            "Opaque next_cursor returned by the previous status page. It is valid only while the repository status is unchanged.",
        },
      },
      required: [],
    },
  ),
  objectTool("git_log", "Get bounded, resumable git commit history.", {
    type: "object",
    properties: {
      repo_path: { type: "string" },
      project_id: { type: "string" },
      limit: {
        type: "number",
        description: `Maximum commits per page. Defaults to ${TOOL_OUTPUT_LIMITS.git.logDefaultResults} and is capped at ${TOOL_OUTPUT_LIMITS.git.logMaxResults}.`,
      },
      branch: { type: "string" },
      cursor: {
        type: "string",
        description:
          "Opaque next_cursor returned by the previous history page. It is valid only while the repository, branch tip, and staged/unstaged state are unchanged.",
      },
    },
    required: [],
  }),
  objectTool("git_branch_list", "List local and remote branches.", {
    type: "object",
    properties: {
      repo_path: { type: "string" },
      project_id: { type: "string" },
      limit: {
        type: "number",
        description: `Maximum branches per page. Defaults to ${TOOL_OUTPUT_LIMITS.git.branchDefaultResults} and is capped at ${TOOL_OUTPUT_LIMITS.git.branchMaxResults}.`,
      },
      cursor: {
        type: "string",
        description: "Opaque next_cursor returned by the previous branch page.",
      },
    },
    required: [],
  }),
  objectTool("git_diff", "Generate a bounded repository diff. Prefer stat or name_only before requesting a patch for a broad change.", {
    type: "object",
    properties: {
      repo_path: { type: "string" },
      project_id: { type: "string" },
      base: { type: "string" },
      head: { type: "string" },
      context_lines: {
        type: "number",
        description: `Patch context lines, clamped to ${TOOL_OUTPUT_LIMITS.git.diffMaxContextLines}.`,
      },
      ignore_whitespace: { type: "boolean" },
      paths: { type: "array", items: { type: "string" } },
      mode: {
        type: "string",
        enum: ["patch", "stat", "name_only"],
        description:
          "Output mode. Defaults to patch; stat and name_only are safer for broad repository changes.",
      },
      require_complete: {
        type: "boolean",
        description:
          "Fail instead of returning an explicitly truncated diff. Native libgit2 patch mode also rejects binary markers, invalid UTF-8 and NUL bytes in rendered data; stat/name_only remain summaries. This fidelity guarantee does not cover WSL. Defaults to false.",
      },
    },
    required: [],
  }),
  objectTool(
    "git_get_tree",
    "Get predicted git tree for current branch/repository.",
    {
      type: "object",
      properties: {
        repo_path: { type: "string" },
        project_id: { type: "string" },
        branch: { type: "string" },
        limit: {
          type: "number",
          description: `Maximum tree nodes per page. Defaults to ${TOOL_OUTPUT_LIMITS.git.treeDefaultResults} and is capped at ${TOOL_OUTPUT_LIMITS.git.treeMaxResults}.`,
        },
        cursor: {
          type: "string",
          description: "Opaque next_cursor returned by the previous tree page.",
        },
      },
      required: [],
    },
  ),
  objectTool("git_add", "Stage files in the repository index.", {
    type: "object",
    properties: {
      repo_path: { type: "string" },
      project_id: { type: "string" },
      paths: { type: "array", items: { type: "string" } },
    },
    required: [],
  }),
  objectTool("git_commit", "Create commit in repository. The message must follow Conventional Commits: type: subject.", {
    type: "object",
    properties: {
      repo_path: { type: "string" },
      project_id: { type: "string" },
      message: { type: "string" },
      stage_all: { type: "boolean" },
    },
    required: ["message"],
  }),
  objectTool(
    "git_checkout",
    "Checkout branch or commit, optionally creating branch.",
    {
      type: "object",
      properties: {
        repo_path: { type: "string" },
        project_id: { type: "string" },
        branch_or_commit: { type: "string" },
        create: { type: "boolean" },
      },
      required: ["branch_or_commit"],
    },
  ),
  objectTool(
    "git_merge",
    "Merge a source branch into a target branch for exactly one project Git repository context.",
    {
      type: "object",
      properties: {
        repo_path: { type: "string" },
        project_id: { type: "string" },
        branch_name: { type: "string" },
        into_branch: { type: "string" },
      },
      required: ["branch_name", "into_branch"],
    },
  ),
  objectTool(
    "git_reset",
    "Move HEAD to a commit, or keep the current HEAD when commit is omitted. soft moves HEAD only and preserves the index and working files. mixed moves HEAD and resets the index while preserving working files. hard moves HEAD and resets the index and tracked working files, discarding tracked changes. hard requires confirm=true and never deletes untracked files.",
    {
      type: "object",
      properties: {
        repo_path: { type: "string" },
        project_id: { type: "string" },
        mode: {
          type: "string",
          enum: ["soft", "mixed", "hard"],
          description:
            "soft changes only HEAD; mixed also resets the index; hard also resets tracked working files.",
        },
        commit: {
          type: "string",
          description: "Target commit or ref. Omit it to reset against the current HEAD.",
        },
        confirm: {
          type: "boolean",
          description:
            "Required and true for hard mode after destructive approval. Ignored for soft and mixed.",
        },
      },
      required: ["mode"],
    },
  ),
  objectTool("git_stash", "Stash local changes.", {
    type: "object",
    properties: {
      repo_path: { type: "string" },
      project_id: { type: "string" },
      message: { type: "string" },
    },
    required: [],
  }),
  objectTool(
    "terminal_create_session",
    "Create a general agent terminal session that is independent from projects and workspaces.",
    {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description:
            "Optional initial directory anywhere on the computer. Defaults to the user home directory.",
        },
      },
      required: [],
    },
  ),
  objectTool(
    "terminal_run",
    "Run a shell command inside an existing agent terminal session. Every command requires a separate user review that cannot be remembered, including in YOLO mode. Output is capped at 1 MiB with an explicit head/tail truncation marker. The command is stopped when its agent generation is cancelled, and inherited output pipes are drained for a bounded interval.",
    {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description:
            "Terminal session identifier returned by terminal_create_session.",
        },
        command: { type: "string", description: "Shell command to execute." },
        timeout_ms: {
          type: "number",
          description:
            "Optional timeout in milliseconds. Defaults to 300000 (5 minutes) and is capped at 1800000 (30 minutes).",
        },
      },
      required: ["session_id", "command"],
    },
  ),
  objectTool(
    "terminal_read",
    "Read the latest bounded output and status from an existing terminal session, including timeout, kill, exit-code, and truncation state.",
    {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description:
            "Terminal session identifier returned by terminal_create_session.",
        },
      },
      required: ["session_id"],
    },
  ),
  objectTool(
    "terminal_kill",
    "Kill the active process group in an existing terminal session, including descendants. A kill requested during process startup is retained until the process can be terminated.",
    {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description:
            "Terminal session identifier returned by terminal_create_session.",
        },
      },
      required: ["session_id"],
    },
  ),
  objectTool(
    "agsdl_get",
    "Read the blueprint attached to this conversation. For projects, start with section files or guide. To read a project file, use section file and file_path. Legacy documents use outline and source with JSON pointers. Omit expected_revision and cursor on the first read. For later pages, pass the returned revision as expected_revision and use the returned offset or cursor.",
    { type: "object", properties: {
      blueprint_id: { type: "string", description: "Optional identity check for the calling blueprint." }, path: { type: "string", allowEmpty: true },
      file_path: { type: "string", description: "Project-relative path from section files." },
      section: { type: "string", enum: ["files", "file", "project_settings", "project_diagnostics", "outline", "outline_entry", "source", "guide", "report", "design", "display", "models", "annex_ids", "error"], description: "Projects default to files. Read file_path with file, and use project_settings and project_diagnostics for Macro settings and file-local diagnostics. Legacy documents default to overview. outline lists pointers; source reads path; guide provides the language authoring rules without searching project files; report reads the original report JSON; models returns a qualified native harness catalogue for 0.3 and 0.4, or not-assessed until runtime is connected; 0.1/0.2 retain macro_models. Other sections read their full JSON text." },
      expected_revision: { type: "string", description: "Use the returned revision for every subsequent page; stale reads fail explicitly." },
      offset: { type: "number", description: "Nonnegative integer. Entry offset for outline; UTF-8 byte offset for text sections. Follow next_offset until null." },
      limit: { type: "number", description: "Positive integer. Up to 200 outline entries (default 100) or 16384 text bytes. A byte budget may return fewer; follow next_offset." },
      cursor: { type: "string", description: "Opaque next_cursor for text sections; binds the target, revision and content. Use instead of offset, with expected_revision. Required to continue models pages because the native harness or historical provider catalog can change independently." },
      report_index: { type: "number", description: "Nonnegative report index from diagnostics, for section report. Default 0; report_count gives the total." },
      entry_index: { type: "number", description: "Entry index from an oversized outline placeholder, for section outline_entry. Preserve the same path filter and revision." },
    }, required: [] },
  ),
  objectTool(
    "agsdl_update",
    "Edit the blueprint attached to this conversation. Read it with agsdl_get and pass its blueprint_id and revision as blueprint_id and expected_revision. For a project, send an ordered file_operations batch, macro_settings, or both. For a legacy document, send exactly one of changes, source, example, design_json, or display_json. Omit unused fields. Returns revision and diagnostics.",
    { type: "object", properties: {
      blueprint_id: { type: "string", description: "Blueprint identity returned by agsdl_get." }, expected_revision: { type: "string", description: "Revision returned by agsdl_get." },
      file_operations: { type: "array", items: { type: "object", properties: {
        op: { type: "string", enum: ["set", "remove", "write", "remove_file"] },
        file: { type: "string", description: "Portable path relative to the project root." },
        pointer: { type: "string", allowEmpty: true, description: "File-local JSON pointer for set/remove." },
        value_json: { type: "string", description: "Exact JSON value for set." },
        text: { type: "string", allowEmpty: true, description: "Complete UTF-8 text for write." },
      }, required: ["op", "file"] } },
      macro_settings: { type: "object", properties: {
        hidden_agent_ids: { type: "array", items: { type: "string" } },
        entry_message_hint: { type: "string", allowEmpty: true, description: "Author's hint for the initial message. Empty clears it." },
        working_folder_mode: { type: "string", enum: ["perExecution", "atLaunch"] },
        start_message_required: { type: "boolean" },
        launch_fields: { type: "array", description: "Replace launch fields. An empty array clears them.", items: {
          type: "object", properties: {
            key: { type: "string" }, label: { type: "string" },
            type: { type: "string", enum: ["text", "number", "boolean"] }, required: { type: "boolean" },
          }, required: ["key", "label", "type", "required"],
        } },
      }, required: [] },
      changes: { type: "array", items: { type: "object", properties: { op: { type: "string", enum: ["set", "remove"] }, path: { type: "string", allowEmpty: true }, value_json: { type: "string", description: "Exact JSON value as text, required for set." } }, required: ["op", "path"] } },
      source: { type: "string", description: "Complete replacement document; prefer changes for focused edits." },
      example: { type: "string", enum: ["release", "feature", "hotfix", "bugfix"], description: "Initialize an empty document in AgSDL 0.5.0." },
      design_json: { type: "string", description: "Complete Macro design metadata as JSON text. Read design_context from agsdl_get first. Metadata stays outside 0.3/0.4 source; requirement targetPath values explicitly adapt supported source fields." },
      display_json: { type: "string", description: "AgSDL 0.3/0.4 Macro display metadata patch as JSON text. Read display_context first. Use title and cards mapping existing JSON pointers to title, description or macroGroup strings. Omitted fields remain unchanged; empty strings clear display overrides. Keeps source identities and bytes unchanged." },
    }, required: ["expected_revision"] },
  ),
  objectTool(
    "agsdl_save_version",
    "Freeze the current system draft as a numbered version. Only call when the user explicitly requests a version. Supply the exact draft revision from agsdl_get, and the user's note if provided.",
    { type: "object", properties: { expected_revision: { type: "string" }, note: { type: "string" } }, required: ["expected_revision"] },
  ),
  objectTool(
    "agsdl_download",
    "Show a download card in the conversation for an existing version of the current system. Omit version for the latest saved version. format defaults to the portable .agsdl archive; use project when the user wants the files as a folder. This does not save a version or write to a destination.",
    { type: "object", properties: { version: { type: "number" }, format: { type: "string", enum: ["archive", "project"] } }, required: [] },
  ),
] satisfies MacroToolRegistryEntry[];

const registryMap = new Map(
  MACRO_TOOL_REGISTRY.map((entry) => [entry.id, entry] as const),
);

export const getMacroToolRegistryEntry = (
  toolId: string,
): MacroToolRegistryEntry | undefined => registryMap.get(toolId);

export const requireMacroToolRegistryEntry = (
  toolId: string,
): MacroToolRegistryEntry => {
  const entry = registryMap.get(toolId);
  if (!entry) {
    throw new Error(`Unknown Macro tool registry entry: ${toolId}`);
  }
  return entry;
};

export const isMacroToolSupportedByCopilot = (toolId: string): boolean =>
  COPILOT_SUPPORTED_TOOL_ID_SET.has(toolId);

export const isMacroToolCopilotBuiltInOverride = (toolId: string): boolean =>
  Boolean(registryMap.get(toolId)?.copilot?.overridesBuiltInTool);

export const filterCopilotSupportedToolIds = (toolIds: string[]): string[] =>
  toolIds.filter(isMacroToolSupportedByCopilot);

export interface FunctionToolShape {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
  };
  overridesBuiltInTool?: true;
}

const toProviderJsonSchema = (schema: JsonSchema): JsonSchema => {
  if (!('type' in schema) || !schema.type) return { ...schema };
  if (schema.type === "object") {
    const { allowEmpty: _allowEmpty, ...providerSchema } = schema;
    return {
      ...providerSchema,
      properties: Object.fromEntries(
        Object.entries(schema.properties ?? {}).map(([key, value]) => [
          key,
          toProviderJsonSchema(value),
        ]),
      ),
      ...(schema.additionalProperties && typeof schema.additionalProperties === "object"
        ? { additionalProperties: toProviderJsonSchema(schema.additionalProperties) }
        : {}),
    };
  }
  if (schema.type === "array") {
    return { ...schema, items: toProviderJsonSchema(schema.items) };
  }
  const { allowEmpty: _allowEmpty, ...providerSchema } = schema;
  return providerSchema;
};

export const toFunctionToolShape = (
  entry: MacroToolRegistryEntry,
): FunctionToolShape => ({
  type: "function",
  function: {
    name: entry.id,
    description: entry.description,
    parameters: toProviderJsonSchema(entry.parameters),
  },
});

export const toCopilotFunctionToolShape = (
  entry: MacroToolRegistryEntry,
): FunctionToolShape => {
  const shape = toFunctionToolShape(entry);
  return entry.copilot?.overridesBuiltInTool
    ? {
        ...shape,
        overridesBuiltInTool: true,
      }
    : shape;
};
