import { planFromChat } from './chatPlan';
import { macroNativeModelEdition } from '../services/agsdl/nativeModelEdition';
import { parseQuestionnairePayloadFromHiddenContext } from '../services/chatQuestionnaires';
import type { ConversationMetadata } from '../types/generated/ipc';
import type { DbConversation } from '../services/tauriIpc';
import type { ConfigDocument,ConfigDocumentKind,ConfigSnapshot,JsonPatchOperation } from '../types/generated/config';
import type { TerminalTabDto } from '../types/generated/ipc/TerminalTabDto';
import { createDemoArchitectLibrary,demoArchitectProjects } from './architectLibrary';
import { DEMO_DATE,demoConversations,demoMessage,demoMessages,demoModel,demoProject,demoProvider,demoSkill } from './fixtures';
import { createDemoOperateExamples } from './operateExamples';

// Chat demo of `request_secret`: a fictional billing MCP server reached with a private key.
const DEMO_SECRET_SERVER = 'facturation';
const DEMO_SECRET_URL = 'https://facturation.example.com/mcp';
const DEMO_SECRET_PROMPT = /factur|cl[ée] d.?api/;
// Store demo: a fictional customer database MCP server declares its login in the vault.
const DEMO_STORE_SERVER = 'clients';
const DEMO_STORE_PROMPT = /mot de passe|identifiant|phrase secr|base clients/;
const demoStoreRefs = {
  DB_USER: `macro-secret://mcp-env/${DEMO_STORE_SERVER}/DB_USER`,
  DB_PASSWORD: `macro-secret://mcp-env/${DEMO_STORE_SERVER}/DB_PASSWORD`,
};
const demoStoreRequest = {
  reason: 'Pour que l’outil Base clients puisse se connecter à votre base de données.',
  fields: [
    { name: 'DB_USER', label: 'Identifiant', placeholder: 'prenom.nom', secret: false },
    { name: 'DB_PASSWORD', label: 'Mot de passe' },
  ],
  destination: { kind: 'store', secret_refs: demoStoreRefs },
};
const demoSecretRequest = {
  reason: 'Pour consulter l’état de la facture F-2026-11 dans votre outil de facturation.',
  fields: [{ name: 'API_KEY', label: 'Clé d’API Facturation', placeholder: 'fac_…' }],
  destination: {
    kind: 'mcp_call', server_id: DEMO_SECRET_SERVER, tool_name: 'invoice_status', arguments: { invoice: 'F-2026-11' },
    delivery: { kind: 'header', name: 'X-Api-Key' },
    result_selection: { field: 'status', choices: ['payée', 'en attente'] },
  },
};
type Args = Record<string, unknown>;
const object = (v: unknown): Args => v && typeof v === 'object' && !Array.isArray(v) ? v as Args : {};
const string = (v: unknown): string => typeof v === 'string' ? v : '';
export class DemoUnsupportedCommand extends Error {
  constructor(public command: string) { super(`Mode démo : cette action n’est pas encore simulée (${command}).`); }
}
/** In-memory backend. Unknown operations fail closed, never forwarded to Tauri. */
export function createDemoRuntime(emit: (name: string, payload: unknown) => void = () => { }, { clock = Date.now } = {}) {
  // Architect and Operate list the same projects; a project created in Architect becomes a launch destination.
  const projects = demoArchitectProjects.map(demoProject);
  const library = createDemoArchitectLibrary();
  const operate = createDemoOperateExamples(library, clock);
  const [homeProject] = projects;
  const conversations = library.conversations;
  conversations.unshift(...structuredClone(demoConversations));
  const messages = library.messages;
  messages.unshift(...structuredClone(demoMessages));
  const readRevisions = new Map(conversations.map(conversation => [conversation.id,
    messages.filter(message => message.conversation_id === conversation.id && message.role === 'assistant').length,
  ]));
  const citations = new Map<string, Args>();
  const invocations = new Map<string, Args>();
  const waitingTools = new Map<string, { name: string; callId: string; note?: string; plan?: ReturnType<typeof planFromChat>; submissions?: string[]; store?: boolean }>();
  // Simulated secret requests. Submitted values are dropped on arrival: never stored, logged or compared.
  const secretRequests = new Map<string, { resolve(outcome: unknown): void; choices: number; timer: ReturnType<typeof setTimeout> }>();
  const values: Args = { leftPanelWidth: 300, architectLeftPanelWidth: 300, rightPanelWidth: 420, lastActiveMode: 'Architect', lastSelectedProjectId: homeProject.id, lastOpenProjectPath: homeProject.path, isLeftPanelOpen: true, isRightPanelOpen: true, onboardingState: { completed: true }, aiContextSelections: {} };
  const settings = new Map<string, string>();
  let sessionContext: Args = { mode: 'Architect', selected_project_id: homeProject.id, selected_group_id: null, selected_task_id: null, active_plan_id: null };
  const projectContexts = new Map<string, Args>(projects.map(project => [project.id, { project_id: project.id, last_plan_id: null,
    architect_conversation_id: null, implement_conversation_id: null }]));
  const files = new Map<string, string>(projects.map(project =>
    [`${project.path}/README.md`, `# ${project.name}\n\n${project.metadata.description}`]));
  const config: ConfigSnapshot = { schemaVersion: 1, effective: { settings: { language: 'fr', appearance: { theme: 'macro-dark' }, notifications: { inAppEnabled: true }, onboarding: { completed: true } }, providers: {}, tools: { mcpServers: { documentation: { enabled: true, name: 'Documentation', transport: { type: 'stdio', command: 'demo-docs' } }, [DEMO_SECRET_SERVER]: { enabled: true, name: 'Facturation', transport: { type: 'streamable_http', url: DEMO_SECRET_URL } }, [DEMO_STORE_SERVER]: { enabled: true, name: 'Base clients', transport: { type: 'stdio', command: 'demo-clients', env: demoStoreRefs } } } }, skills: {}, agents: {}, git: {}, runtime: {} }, projectEffective: {}, documents: [], provenance: [], diagnostics: [], pendingRestartPaths: [] };
  let revision = 1;
  const document = (kind: ConfigDocumentKind): ConfigDocument => ({ kind, scope: { type: 'user' }, value: config.effective[kind] ?? {}, etag: String(revision), readOnly: false, invalid: false, filePath: `/demo/config/${kind}.json`, diagnostics: [] });
  const fileKey = (a: Args) => string(a.path);
  const terminalTabs: TerminalTabDto[] = [];
  const activeStreams = new Map<string, ReturnType<typeof setTimeout>>();
  const seen = new Map<string, number>();
  const unsupported = new Set<string>();
  const state = () => ({ schemaVersion: 1, values: structuredClone(values) });
  const listFiles = (path: string) => {
    const prefix = path.replace(/\/$/, '') + '/';
    const entries = new Map();
    for (const [file, content] of files) {
      if (!file.startsWith(prefix))
        continue;
      const relative = file.slice(prefix.length);
      const name = relative.split('/')[0];
      entries.set(name, { name, path: prefix + name, relative_path: relative, kind: relative.includes('/') ? 'directory' : 'file', is_hidden: name.startsWith('.'), is_readonly: false, created: DEMO_DATE, size: content.length, modified: DEMO_DATE, language: file.endsWith('.ts') ? 'typescript' : null });
    }
    return [...entries.values()];
  };
  const invoke = async (command: string, args: Args = {}): Promise<unknown> => {
    seen.set(command, (seen.get(command) ?? 0) + 1);
    const request = object(args.request);
    switch (command) {
      case 'execution_submit_human030':
      case 'architect_launch_prepare':
      case 'architect_launch_get_automatic_folder':
      case 'architect_launch_set_automatic_folder':
      case 'architect_launch_start':
      case 'architect_launch_run_systems':
      case 'architect_launch_list_files':
      case 'architect_launch_read_file':
      case 'architect_execution_hidden_agents':
      case 'execution_list_project_scopes030':
      case 'architect_list_uses':
      case 'execution_list_runs030':
      case 'execution_read_snapshot':
      case 'execution_read_runtime_projection030':
      case 'execution_read_humans030':
      case 'execution_read_run_correlation030':
      case 'execution_deliver030':
      case 'execution_control030':
      case 'execution_stop':
      case 'execution_delete030':
      case 'execution_update_operate_inbox':
        return structuredClone(await operate(command, args));
    }
    if (command === 'architect_create_project') {
      // The demo installs its transport before stores load. Publish only at creation,
      // without replacing the user's current selection or reloading the workspace.
      const { useAppStore } = await import('../stores/useAppStore');
      const created = library.createProject(string(args.name));
      const project = demoProject({ ...created, mount: created.id, description: '' });
      projects.push(project);
      useAppStore.setState(state => ({ standaloneProjects: [...state.standaloneProjects, structuredClone(project)] }));
      return structuredClone(created);
    }
    if (command.startsWith('architect_')) return structuredClone(library.invoke(command, args));
    switch (command) {
      case 'chat_admission_open_browser':
      case 'chat_admission_close_browser': return;
      case 'chat_admission_mode': return null;
      case 'chat_admission_begin':
        if (conversations.some(item => item.id === args.conversationId)) return { kind: 'conversation' };
        throw new DemoUnsupportedCommand(command);
      case 'chat_admission_begin_intent': {
        const identity = object(args.identity);
        if (identity.kind === 'question' && messages.some(item => item.conversation_id === identity.conversationId &&
          item.id === identity.id && item.role === 'assistant')) return { kind: 'conversation' };
        if (identity.kind === 'recovery' && (identity.id === 'composer-draft' || identity.id === 'questionnaire-draft') &&
          (args.mutation === 'remove' || (args.mutation === 'retain' && conversations.some(item => item.id === identity.conversationId)))) {
          return { kind: 'conversation' };
        }
        throw new DemoUnsupportedCommand(command);
      }
      case 'execution_model_choices':return {revision:'demo-1',models:[{providerId:demoProvider.id,modelId:demoModel.model_id,providerName:demoProvider.name,modelName:demoModel.name,edition:macroNativeModelEdition(demoProvider.id,demoModel.model_id)}],unavailableProviders:[]};
      case 'execution_read_intents': return [];
      case 'execution_list_runs': return { runs: [], nextCursor: null };
      case 'frontend_log': return;
      case 'db_list_conversation_goal_audits':
      case 'db_list_unresolved_tool_invocations': return [];
      // Chat only offers the simulated secret request; other tools have no demo scenario.
      case 'tool_get_mode_policy': return { allowed_tool_ids: args.mode === 'Chat' ? ['request_secret'] : [], enforce_macro_only_writes: true, capabilities: [] };
      case 'repository_instructions_load': return { sources: [], issues: [], totalBytes: 0, fileLimit: 16, byteLimit: 65536 };
      case 'plugin:app|version': return '0.0.0-demo';
      case 'window_maximize': return;
      case 'mcp_runtime_connect': {
        const selector = object(args.selector);
        return { key: { serverId: selector.serverId, projectId: null, projectIds: selector.projectIds ?? [], configGeneration: 1 },
          status: 'ready', updatedAt: DEMO_DATE };
      }
      case 'mcp_private_call': {
        // Like the desktop app, a single secret request may wait for an answer at a time.
        if (secretRequests.size > 0) throw new Error('A private request is already active.');
        const selection = args.resultSelection === undefined ? undefined : object(args.resultSelection);
        const delivery = args.delivery === undefined ? undefined : object(args.delivery);
        if (object(args.selector).serverId !== DEMO_SECRET_SERVER) throw new Error('Private authentication is unavailable for this MCP operation.');
        const requestId = crypto.randomUUID();
        const channel = args.channel as { onmessage?: (prompt: unknown) => void } | undefined;
        return new Promise(resolve => {
          const timer = setTimeout(() => { secretRequests.delete(requestId); resolve({ kind: 'expired' }); }, 120_000);
          secretRequests.set(requestId, { resolve, timer, choices: Array.isArray(selection?.choices) ? selection.choices.length : 0 });
          channel?.onmessage?.({ id: requestId, destination: DEMO_SECRET_URL, toolName: string(args.toolName),
            headerName: delivery?.kind === 'header' ? string(delivery.name).toLowerCase() : 'authorization' });
        });
      }
      case 'secret_request_storable_refs': return Object.values(demoStoreRefs);
      case 'secret_request_store': {
        // Like the desktop app, a single secret request may wait for an answer at a time.
        if (secretRequests.size > 0) throw new Error('A private request is already active.');
        const fields = Array.isArray(args.fields) ? args.fields.map(object) : [];
        const refs = Array.isArray(args.secretRefs) ? args.secretRefs.map(string) : [];
        const known: string[] = Object.values(demoStoreRefs);
        if (!fields.length || refs.length !== fields.length || refs.some(ref => !known.includes(ref))) {
          throw new Error('Private authentication is unavailable for this MCP operation.');
        }
        const requestId = crypto.randomUUID();
        const channel = args.channel as { onmessage?: (prompt: unknown) => void } | undefined;
        return new Promise(resolve => {
          const timer = setTimeout(() => { secretRequests.delete(requestId); resolve({ kind: 'expired' }); }, 300_000);
          secretRequests.set(requestId, { resolve, timer, choices: 0 });
          channel?.onmessage?.({ id: requestId, targets: fields.map((field, index) => ({
            field: string(field.name), kind: 'mcpEnv', serverId: DEMO_STORE_SERVER, serverName: 'Base clients',
            key: refs[index].split('/').at(-1), header: false, rule: 'text', replaces: false,
          })) });
        });
      }
      case 'mcp_private_reply': {
        const pending = secretRequests.get(string(args.id));
        if (!pending) throw new Error('Private authentication is unavailable for this MCP operation.');
        secretRequests.delete(string(args.id));
        clearTimeout(pending.timer);
        // Only the presence of an answer matters here; the values are not read.
        pending.resolve(args.values ? { kind: 'completed', choice: pending.choices ? 1 : null } : { kind: 'declined' });
        return;
      }
      case 'mcp_runtime_refresh_catalog': return { key: args.key, tools: [], refreshedAt: DEMO_DATE };
      case 'mcp_runtime_open_interaction_port': return 'demo-port';
      case 'mcp_runtime_close_interaction_port': return;
      case 'mcp_runtime_get_snapshot': return { generatedAt: DEMO_DATE, servers: [] };
      case 'speech_list_provider_configs': return [];
      case 'db_reconcile_project_registry': return { conversations_updated: 0, project_contexts_deleted: 0, project_contexts_updated: 0, session_context_updated: false };
      case 'window_is_maximized': return false;
      case 'window_outer_size': return { width: 1440, height: 900 };
      case 'window_outer_position': return { x: 0, y: 0 };
      case 'window_scale_factor': return 1;
      case 'window_set_zoom':
      case 'window_set_position':
      case 'window_set_size':
      case 'window_set_traffic_light_position':
      case 'show_main_window':
      case 'workspace_architect_invalidate': return;
      case 'terminal_list_tabs': return terminalTabs;
      case 'terminal_create_run_tab': {
        const label = string(args.label);
        const tab: TerminalTabDto = { id: crypto.randomUUID(), kind: 'manual', task_id: `agsdl-run:${string(args.systemStartId)}`, project_id: 'agsdl-run', project_name: label, mount_name: label, workspace_path: homeProject.path, cwd: homeProject.path, title: string(args.title) || 'Terminal démo', status: 'idle', snapshot: 'Mode démo : aucune commande système ne sera exécutée.\r\n$ ', last_command: null, last_exit_code: null, has_live_session: true, is_restored: false, output_sequence: 0, generation: 1, created_at: DEMO_DATE, updated_at: DEMO_DATE };
        terminalTabs.push(tab);
        return tab;
      }
      case 'terminal_reconnect_tab': return terminalTabs.find(t => t.id === args.tabId);
      case 'terminal_execute_command':
      case 'terminal_write_input': {
        const t = terminalTabs.find(t => t.id === args.tabId);
        if (t) {
          const cmd = string(args.command ?? args.data);
          t.last_command = cmd;
          t.snapshot += cmd + '\r\n[Simulation] Commande reçue. Aucun processus exécuté.\r\n$ ';
          t.output_sequence++;
          emit('terminal:output', { tab_id: t.id, data: t.snapshot, sequence: t.output_sequence });
        }
        return t;
      }
      case 'terminal_interrupt':
      case 'terminal_resize': return terminalTabs.find(t => t.id === args.tabId);
      case 'terminal_clear_tab': {
        const t = terminalTabs.find(t => t.id === args.tabId);
        if (t)
          t.snapshot = '$ ';
        return t;
      }
      case 'terminal_close_tab': {
        const i = terminalTabs.findIndex(t => t.id === args.tabId);
        if (i >= 0)
          terminalTabs.splice(i, 1);
        return;
      }
      case 'list_external_apps': return [];
      case 'app_update_status':
      case 'app_update_check_and_stage': return { currentVersion: '0.1.8', update: null };
      case 'updater_target': return 'darwin-aarch64';
      case 'db_get_initialization_status':
      case 'db_retry_initialize': return { status: 'ready', message: null };
      case 'profile_startup_recovery': return null;
      case 'local_backup_status': return { browser: null };
      case 'config_get_snapshot':
      case 'config_list': return { ...structuredClone(config), documents: Object.keys(config.effective).map(k => document(k as ConfigDocumentKind)) };
      case 'config_get_document':
      case 'config_get':
      case 'config_reload': return document(args.kind as ConfigDocumentKind);
      case 'config_list_pending_changes':
      case 'config_list_orphan_secrets': return [];
      case 'config_validate_document':
      case 'config_validate': return { valid: true, diagnostics: [] };
      case 'config_get_schema': return { type: 'object', properties: {} };
      case 'config_apply_patch':
      case 'config_patch': {
        const kind = request.kind as ConfigDocumentKind;
        for (const op of (request.patch ?? []) as JsonPatchOperation[]) {
          const keys = op.path.split('/').slice(1).map(x => x.replaceAll('~1', '/').replaceAll('~0', '~'));
          if (keys.some(x => ['__proto__', 'constructor', 'prototype'].includes(x)))
            throw new Error('Invalid demo configuration path');
          let target = object(config.effective[kind]);
          config.effective[kind] = target;
          if (!keys.length) {
            config.effective[kind] = 'value' in op ? op.value : {};
            continue;
          }
          for (const k of keys.slice(0, -1)) {
            target[k] ??= {};
            target = object(target[k]);
          }
          if (op.op === 'remove')
            delete target[keys.at(-1)!];
          else if ('value' in op)
            target[keys.at(-1)!] = op.value;
        }
        revision++;
        emit('config:changed', {});
        return { status: 'applied', document: document(kind), pendingChange: null, restartRequired: false };
      }
      case 'state_get_snapshot': return state();
      case 'state_set_value':
        values[string(args.key)] = args.value;
        return state();
      case 'state_delete_value':
        delete values[string(args.key)];
        return state();
      case 'state_clear':
        Object.keys(values).forEach(k => delete values[k]);
        return state();
      case 'db_compare_and_swap_app_setting': {
        const k = string(args.key);
        const applied = (settings.get(k) ?? null) === (args.expectedValueJson ?? null);
        if (applied)
          settings.set(k, string(args.valueJson));
        return { applied };
      }
      case 'http_release_webview_resource': return;
      case 'db_delete_conversation_toolbox_state':
      case 'db_delete_conversation_compaction_state': return;
      case 'db_get_setting': return settings.get(string(args.key)) ?? null;
      case 'db_set_setting':
        settings.set(string(args.key), string(args.value));
        return;
      case 'db_get_app_setting': return settings.has(string(args.key)) ? { key: args.key, value_json: settings.get(string(args.key)), updated_at: DEMO_DATE } : null;
      case 'db_set_app_setting':
        settings.set(string(args.key), string(args.valueJson));
        return { key: args.key, value_json: args.valueJson, updated_at: DEMO_DATE };
      case 'db_delete_app_setting': return settings.delete(string(args.key));
      case 'db_get_session_context_state': return structuredClone(sessionContext);
      case 'db_get_project_context_state': return structuredClone(projectContexts.get(string(args.projectId)) ?? null);
      case 'db_upsert_session_context_state':
        sessionContext = { ...sessionContext, ...object(args.input) };
        return structuredClone(sessionContext);
      case 'db_upsert_project_context_state': {
        const input = object(args.input);
        const id = string(input.project_id);
        const context = { ...projectContexts.get(id), ...input };
        projectContexts.set(id, context);
        return structuredClone(context);
      }
      case 'workspace_create_project': {
        const p = { ...structuredClone(homeProject), id: crypto.randomUUID(), name: string(args.name) || 'Nouveau projet', path: string(args.path) || '/demo/new-project' };
        p.metadata.description = string(args.description);
        projects.push(p);
        return p;
      }
      case 'workspace_remove_project': {
        const id = string(args.projectId);
        const i = projects.findIndex(p => p.id === id);
        if (i >= 0)
          projects.splice(i, 1);
        return [];
      }
      case 'workspace_update_project_access':
      case 'workspace_update_project_git_flow': return projects.find(p => p.id === args.projectId);
      case 'workspace_get_bootstrap': return { plan: null, standaloneProjects: structuredClone(projects), projectGroups: [], planNodes: [], predictedBranches: [] };
      case 'workspace_list_projects': return [];
      case 'workspace_get_active_root': return '/demo';
      case 'workspace_get_metadata': return { workspace_path: '/demo', metadata_path: '/demo/.macro', project_count: projects.length };
      case 'workspace_resolve_project_icons': return [];
      case 'db_list_conversations': return conversations;
      case 'db_conversation_import_archives':
        if (Array.isArray(args.ids) && args.ids.length === 0) return;
        throw new DemoUnsupportedCommand(command);
      case 'db_conversation_metadata': return conversations.map(conversation => {
        const thread = messages.filter(message => message.conversation_id === conversation.id);
        const replies = thread.filter(message => message.role === 'assistant');
        const lastReply = replies.at(-1);
        const lastMessage = thread.at(-1);
        return {
          conversation_id: conversation.id, revision: replies.length, archived: false,
          response_revision: replies.length, read_revision: readRevisions.get(conversation.id) ?? 0,
          pending_tool: false, provider_failed: false,
          question_message_id: lastMessage?.role === 'assistant' && parseQuestionnairePayloadFromHiddenContext(lastMessage.hidden_context ?? undefined)
            ? lastMessage.id : null,
          preview_message_id: lastReply?.id ?? null,
        } satisfies ConversationMetadata;
      });
      case 'db_conversation_response_version': {
        const message = messages.find(item => item.id === args.messageId && item.role === 'assistant');
        return message ? messages.filter(item => item.conversation_id === message.conversation_id && item.role === 'assistant').indexOf(message) + 1 : 0;
      }
      case 'db_conversation_acknowledge': {
        const conversationId = string(args.conversationId);
        const observed = Array.isArray(args.observed) ? args.observed.filter((item): item is number => typeof item === 'number') : [];
        readRevisions.set(conversationId, Math.max(readRevisions.get(conversationId) ?? 0, ...observed));
        return;
      }
      case 'db_get_chat_snapshot': return { conversations, messages };
      case 'db_get_chat_bootstrap_snapshot': return { conversations, messages_by_conversation_id: Object.fromEntries(conversations.map(c => [c.id, messages.filter(m => m.conversation_id === c.id)])) };
      case 'db_list_messages_bounded':
      case 'db_get_message': return structuredClone(messages.find(item => item.id === args.messageId) ?? null);
      case 'db_list_messages': return messages.filter(m => m.conversation_id === args.conversationId);
      case 'db_get_conversation': return conversations.find(c => c.id === args.id) ?? null;
      case 'db_create_conversation': {
        const c: DbConversation = { ...structuredClone(demoConversations[0]), ...args, id: crypto.randomUUID(), title: string(args.title) || 'Nouvelle conversation', scope_mode: (args.scopeMode ?? 'Chat') as DbConversation['scope_mode'], project_id: string(args.projectId) || null, task_id: null, message_count: 0 };
        conversations.unshift(c);
        return c;
      }
      case 'db_rename_conversation':
      case 'db_update_conversation_details': {
        const c = conversations.find(c => c.id === args.id);
        if (c)
          c.title = string(args.title);
        return;
      }
      case 'db_update_conversation_scope':
      case 'db_update_conversation_ai_selection': {
        const c = conversations.find(c => c.id === args.id);
        if (c) {
          if (args.providerId)
            c.provider_id = string(args.providerId);
          if (args.modelId)
            c.model_id = string(args.modelId);
        }
        return;
      }
      case 'db_toggle_pin_conversation': {
        const c = conversations.find(c => c.id === args.id);
        if (c)
          c.is_pinned = !c.is_pinned;
        return c?.is_pinned ?? false;
      }
      case 'db_delete_conversation_by_id':
      case 'db_delete_conversations_by_ids': {
        const ids = (args.ids ?? [args.id]) as string[];
        for (let i = conversations.length - 1; i >= 0; i--)
          if (ids.includes(conversations[i].id))
            conversations.splice(i, 1);
        return;
      }
      case 'db_create_message':
      case 'db_insert_message': {
        const input = object(args.params ?? args.input);
        const a = { ...args, ...input };
        const m = demoMessage(string(a.conversationId ?? a.conversation_id), string(a.role), string(a.content));
        if (typeof a.id === 'string')
          m.id = a.id;
        m.hidden_context = typeof (a.hiddenContext ?? a.hidden_context) === 'string' ? String(a.hiddenContext ?? a.hidden_context) : null;
        m.context_refs_json = typeof (a.contextRefsJson ?? a.context_refs_json) === 'string' ? String(a.contextRefsJson ?? a.context_refs_json) : null;
        messages.push(m);
        return m;
      }
      case 'db_import_messages': {
        const imported = (args.messages as Args[]).map(m => ({ ...demoMessage(string(args.conversationId), string(m.role), string(m.content)), ...m, conversation_id: string(args.conversationId) }));
        messages.push(...imported);
        return imported;
      }
      case 'db_update_message': {
        const m = messages.find(m => m.id === args.id);
        if (m)
          m.content = string(args.content);
        return;
      }
      case 'db_get_conversation_compaction_state':
      case 'db_get_conversation_toolbox_state':
      case 'db_get_conversation_goal':
      case 'db_get_current_conversation_goal':
        return null;
      case 'db_upsert_conversation_citation': {
        const input = object(args.input);
        const row = { ...input, created_at: input.timestamp ?? DEMO_DATE, updated_at: input.timestamp ?? DEMO_DATE };
        citations.set(string(input.id), row);
        return row;
      }
      case 'db_list_conversation_citations': return [...citations.values()].filter(item => item.conversation_id === args.conversationId);
      case 'db_get_conversation_citation_content': return citations.get(string(args.id))?.content ?? null;
      case 'db_delete_conversation_citation': citations.delete(string(args.id)); return;
      case 'db_delete_conversation_citations': {
        for (const [id, item] of citations) if (item.conversation_id === args.conversationId) citations.delete(id);
        return;
      }
      case 'db_record_tool_invocation': {
        const input = object(args.input);
        const key = JSON.stringify([input.conversationId, input.turnId, input.messageId, input.callId]);
        const existing = invocations.get(key);
        if (existing) return { invocation: existing, is_new: false };
        invocations.set(key, input);
        return { invocation: input, is_new: true };
      }
      case 'db_complete_tool_invocation': return object(args.input);
      case 'db_mark_tool_invocation_unknown': return object(args.identity);
      case 'db_pilot_message_images':
      case 'db_list_tool_invocations':
      case 'db_list_recoverable_goal_audits': return [];
      case 'db_list_provider_configs': return [demoProvider];
      case 'db_list_provider_models':
      case 'ai_sync_provider_models': return [demoModel];
      case 'db_get_provider_settings': return { provider_id: args.providerId, filter_free_models: false, copilot_send_timeout_ms: null };
      case 'ai_get_dev_provider_overrides':
      case 'ai_load_dev_provider_overrides': return null;
      case 'ai_provision_macro_ai': return { status: 'ready', provider_id: 'demo-provider' };
      case 'ai_stream_chat': {
        const id = string(request.requestId ?? request.request_id);
        const conversationId = request.conversationId ?? request.conversation_id;
        const isBlueprint = conversations.some(item => item.id === conversationId && item.scope_mode === 'Architect');
        const user = Array.isArray(request.messages) ? request.messages.map(object).reverse().find(message => message.role === 'user') : undefined;
        const prompt = (typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content ?? '')).toLowerCase();
        const draft = isBlueprint && library.forConversation(string(conversationId));
        const plan = draft && !draft.origin ? planFromChat(prompt, draft.document.source) : undefined;
        const download = /télécharg|export|download/.test(prompt);
        const freeze = /(?:enregistr|fig[eé]|sav[eé]|cr[eé]|freeze).*version/.test(prompt);
        const store = !isBlueprint && DEMO_STORE_PROMPT.test(prompt);
        const secret = store || (!isBlueprint && DEMO_SECRET_PROMPT.test(prompt));
        const tool = plan ? 'agsdl_get' : isBlueprint && (download || freeze)
          ? download ? 'agsdl_download' : 'agsdl_get'
          : secret ? 'request_secret' : undefined;
        activeStreams.set(id, setTimeout(() => {
          activeStreams.delete(id);
          if (tool) {
            const callId = crypto.randomUUID();
            const match = prompt.match(/\b(?:version\s+|v)(\d+)\b/);
            const note = typeof user?.content === 'string' ? user.content.match(/[“«"]([^”»"]+)[”»"]/)?.[1]?.trim() : undefined;
            waitingTools.set(id, { name: tool, callId, note, plan, store });
            emit('ai:tool-request', { request_id: id, tool_call_id: callId, tool_name: tool,
              args: tool === 'request_secret' ? store ? demoStoreRequest : demoSecretRequest : tool === 'agsdl_get' ? { section: 'files' }
                : tool === 'agsdl_download' ? (match ? { version: Number(match[1]) } : {}) : { expected_revision: 'demo-current', ...(note ? { note } : {}) } });
            return;
          }
          const text = 'Dans cette démonstration, je peux vous aider à explorer le système et les écrans de Macro. Les réponses sont simulées localement. Aucun fichier réel ni fournisseur IA n’est utilisé.';
          emit('ai:stream', { request_id: id, delta: text });
          emit('ai:done', { request_id: id, output_text: text, visible_text: text, tool_calls: [], completion_reason: 'completed' });
        }, 600));
        return;
      }
      case 'ai_submit_tool_result': {
        const id = string(request.request_id);
        const tool = waitingTools.get(id);
        if (!tool || request.tool_call_id !== tool.callId) return;
        waitingTools.delete(id);
        const result = string(request.result);
        if (tool.name === 'request_secret' && tool.store) {
          const text = request.is_error
            ? 'Rien n’a été enregistré : la demande a été refusée ou a expiré.'
            : 'C’est enregistré dans le coffre de Macro : l’outil Base clients pourra se connecter. Je n’ai vu ni votre identifiant ni votre mot de passe, et la démonstration ne les a pas conservés.';
          emit('ai:stream', { request_id: id, delta: text });
          emit('ai:done', { request_id: id, output_text: text, visible_text: text, tool_calls: [], completion_reason: 'completed' });
          return;
        }
        if (tool.name === 'request_secret') {
          let status: string | undefined;
          try { status = string(object(JSON.parse(result)).value); } catch { /* Declined, expired or failed. */ }
          const text = status
            ? `La facture F-2026-11 est ${status}. Votre clé est restée dans la carte privée : je ne l’ai jamais vue et la démonstration ne l’a pas conservée.`
            : 'Je n’ai pas pu consulter la facture : la demande de clé a été refusée ou a expiré. Aucune valeur n’a été transmise.';
          emit('ai:stream', { request_id: id, delta: text });
          emit('ai:done', { request_id: id, output_text: text, visible_text: text, tool_calls: [], completion_reason: 'completed' });
          return;
        }
        const submissions = tool.submissions ?? [];
        if (typeof request.submission_id === 'string') submissions.push(request.submission_id);
        // A library draft has a live revision. Read it through the same tools as a provider.
        if (tool.name === 'agsdl_get' && !request.is_error) {
          let revision: string | undefined;
          let blueprintId: string | undefined;
          try {
            const info = object(JSON.parse(result));
            revision = string(info.revision);
            blueprintId = string(info.blueprint_id);
          } catch { /* No usable revision. */ }
          if (revision && tool.plan && blueprintId) {
            const callId = crypto.randomUUID();
            const { file_operations, macro_settings } = tool.plan;
            waitingTools.set(id, { name: 'agsdl_update', callId, submissions, plan: tool.plan });
            emit('ai:tool-request', { request_id: id, tool_call_id: callId, tool_name: 'agsdl_update',
              args: { blueprint_id: blueprintId, expected_revision: revision, file_operations, macro_settings } });
            return;
          }
          if (revision && !tool.plan) {
            const callId = crypto.randomUUID();
            waitingTools.set(id, { name: 'agsdl_save_version', callId, submissions });
            emit('ai:tool-request', { request_id: id, tool_call_id: callId, tool_name: 'agsdl_save_version',
              args: { expected_revision: revision, ...(tool.note ? { note: tool.note } : {}) } });
            return;
          }
        }
        const text = request.is_error ? result : tool.name === 'agsdl_update' && tool.plan ? tool.plan.reply : tool.name === 'agsdl_get'
          ? 'Impossible de lire la révision du brouillon. Aucune version n’a été enregistrée.' : tool.name === 'agsdl_download'
          ? 'Vous pouvez télécharger cette version du système.' : 'Cette version du système est enregistrée.';
        emit('ai:stream', { request_id: id, delta: text });
        emit('ai:done', { request_id: id, output_text: text, visible_text: text, tool_calls: [], completion_reason: 'completed',
          accepted_submission_ids: submissions });
        return;
      }
      case 'ai_cancel_stream': {
        const id = string(args.requestId);
        waitingTools.delete(id);
        clearTimeout(activeStreams.get(id));
        activeStreams.delete(id);
        return;
      }
      case 'skills_list': return { skills: [demoSkill] };
      case 'skills_get': return { skill: demoSkill, body: 'Avant une publication, vérifie les tests, les changements et les installateurs. Présente les points qui demandent une décision. Dans cette démonstration, simule les résultats sans accéder à des fichiers réels.' };
      case 'skills_open_location': return;
      case 'git_detect_gitflow': return { baseBranch: 'main', mainBranch: 'main', featurePrefix: 'feature/', releasePrefix: 'release/', hotfixPrefix: 'hotfix/', isGitRepo: true };
      case 'fs_read_file': {
        const path = string(args.path);
        const key = fileKey(args);
        if (!files.has(key))
          throw new Error(`Fichier de démonstration introuvable : ${path}`);
        const content = files.get(key)!;
        return { content, encoding: 'utf-8', language: path.endsWith('.ts') ? 'typescript' : 'markdown', size: content.length, is_binary: false, revision: String(revision) };
      }
      case 'fs_write_file': {
        files.set(fileKey(args), string(args.content));
        revision++;
        return { path: args.path, bytes_written: string(args.content).length, revision: String(revision) };
      }
      case 'fs_delete': {
        const key = fileKey(args);
        for (const k of files.keys())
          if (k === key || (args.recursive && k.startsWith(key + '/')))
            files.delete(k);
        return;
      }
      case 'fs_exists': return files.has(fileKey(args)) || listFiles(string(args.path)).length > 0;
      case 'fs_list_dir': return listFiles(string(args.path));
      case 'fs_stat': {
        const path = string(args.path);
        const content = files.get(fileKey(args));
        if (content === undefined && !projects.some(project => project.path === path) && !listFiles(path).length) {
          throw new Error('Demo path does not exist');
        }
        return {
          path, name: path.split('/').at(-1), kind: content === undefined ? 'directory' : 'file',
          size: content?.length ?? 0, modified: DEMO_DATE, permissions: content === undefined ? '0755' : '0644',
          is_readonly: false,
        };
      }
      case 'mcp_list_servers':
      case 'mcp_list_tools': return [];
      case 'terminal_list':
      case 'terminal_list_sessions': return [];
      case 'plugin:http|fetch': {
        if (string(object(args.clientConfig).url) !== 'https://models.dev/api.json')
          throw new DemoUnsupportedCommand(command);
        return 1;
      }
      case 'plugin:http|fetch_send': return { status: 200, statusText: 'OK', url: 'https://models.dev/api.json', headers: [], rid: 1 };
      case 'plugin:http|fetch_read_body': return [1];
      case 'plugin:http|fetch_cancel':
      case 'plugin:http|fetch_cancel_body': return;
      case 'plugin:dialog|open': return homeProject.path;
      case 'plugin:dialog|save': return '/demo/export.json';
      case 'plugin:os|platform': return 'linux';
      case 'plugin:os|type': return 'linux';
      case 'plugin:os|version': return 'Demo';
      case 'plugin:path|resolve_directory': return '/demo';
      case 'plugin:window|inner_size':
      case 'plugin:window|outer_size': return { width: 1280, height: 800 };
      case 'plugin:window|inner_position':
      case 'plugin:window|outer_position': return { x: 0, y: 0 };
      case 'plugin:window|scale_factor': return 1;
      case 'plugin:window|is_maximized':
      case 'plugin:window|is_fullscreen':
      case 'plugin:window|is_minimized': return false;
      case 'plugin:window|is_focused':
      case 'plugin:window|is_visible': return true;
      case 'plugin:window|available_monitors': return [];
      case 'plugin:window|current_monitor':
      case 'plugin:window|primary_monitor': return null;
      case 'plugin:webview|set_webview_zoom':
      case 'plugin:window|show':
      case 'plugin:window|set_focus':
      case 'plugin:window|set_size':
      case 'plugin:window|set_position':
      case 'plugin:window|set_background_color':
      case 'plugin:window|set_theme':
      case 'plugin:window|set_title':
      case 'plugin:window|start_dragging': return;
      case 'plugin:notification|is_permission_granted': return false;
      default:
        if (!unsupported.has(command))
          console.warn('[demo:unsupported]', command, JSON.stringify(args));
        unsupported.add(command);
        throw new DemoUnsupportedCommand(command);
    }
  };
  return { invoke, unsupported, seen, projects, conversations, messages, files };
}
