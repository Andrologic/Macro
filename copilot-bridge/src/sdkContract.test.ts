import { describe, expect, it, mock } from 'bun:test';
import type { PermissionRequest, ToolInvocation } from '@github/copilot-sdk';
import { MACRO_TOOL_REGISTRY, filterCopilotSupportedToolIds, requireMacroToolRegistryEntry, toFunctionToolShape } from '../../src/shared/macroToolRegistry';
import { collectAllowedTools } from '../../src/services/ai/toolDefinitions';
import { mcpDiscoveryToolShapes } from '../../src/services/mcp/toolDiscovery';
import type { BridgeControlChannel } from './controlChannel';

process.env.MACRO_COPILOT_BRIDGE_TEST_IMPORT = '1';
const { __testables } = await import('./index');
const definitions = (ids: string[]) => ids.map(id => toFunctionToolShape(requireMacroToolRegistryEntry(id)));
const invocation = (name: string, args: Record<string, unknown> = {}): ToolInvocation => ({
  sessionId: 'session', toolCallId: `call-${name}`, toolName: name, arguments: args,
});
const unsupported = [
  'config_get', 'config_list', 'config_patch', 'config_validate',
  'skill_activate', 'skill_read_resource', 'skill_run_script',
  'task_artifact_get', 'task_artifact_list', 'task_artifact_put', 'task_todo_get', 'task_todo_update',
];

describe('installed Copilot SDK contract', () => {
  it('passes supported reasoning efforts unchanged and rejects values outside the SDK contract', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
      expect(__testables.parseSdkReasoningEffort(effort)).toBe(effort);
    }
    for (const absent of [undefined, null, '']) expect(__testables.parseSdkReasoningEffort(absent)).toBeUndefined();
    for (const invalid of ['max', 'minimal', 'HIGH', 1, {}]) {
      expect(() => __testables.parseSdkReasoningEffort(invalid)).toThrow('Invalid reasoning_effort value');
    }
  });

  it('validates the unknown SDK tool argument envelope before invoking the relay', async () => {
    const [tool] = __testables.buildMacroTools({
      request_id: 'request', model_id: 'model', messages: [], allowed_tool_ids: ['read_file'], tools: definitions(['read_file']),
    });
    for (const invalid of [null, [], 'text', 1]) {
      await expect(tool.handler(invalid, invocation(tool.name))).resolves.toBe('Error executing read_file: Tool arguments must be an object.');
    }
    await expect(tool.handler({ file: 'README.md' }, invocation(tool.name))).resolves.toContain('Macro frontend relay is unavailable');
  });

  it('excludes all twelve unsupported routes even when both supplied and allowed', () => {
    const tools = __testables.buildMacroTools({
      model_id: 'model', messages: [], allowed_tool_ids: unsupported, tools: definitions(unsupported),
    });
    expect(tools).toEqual([]);
    expect(filterCopilotSupportedToolIds(unsupported)).toEqual([]);
  });

  it('keeps the frontend web exclusion and schema at the SDK builder boundary', () => {
    const tools = collectAllowedTools({ allowedTools: new Set(['web_fetch', 'ast_grep']), enableWebFetch: false, enableWebSearch: false }) as ReturnType<typeof definitions>;
    tools[0].function.parameters = { type: 'object', properties: { pattern: { type: 'string', enum: ['fixture'] } }, required: ['pattern'] };
    const sdkTools = __testables.buildMacroTools({ model_id: 'model', messages: [], allowed_tool_ids: ['web_fetch', 'ast_grep'], tools });
    expect(sdkTools.map(tool => tool.name)).toEqual(['ast_grep']);
    expect(sdkTools[0].parameters).toEqual(tools[0].function.parameters);
  });

  it.each([false, true])('preserves web availability %s and scoped schemas through the session configuration and handler', async enabled => {
    const allowed = ['web_fetch', 'skill_activate', 'skill_read_resource', 'skill_run_script', 'apply_patch', 'ast_grep'];
    const tools = collectAllowedTools({
      allowedTools: new Set(allowed), enableWebFetch: enabled, enableWebSearch: false,
      skillToolIds: ['approved-skill'], runnableSkillToolIds: ['trusted-skill'],
    }) as ReturnType<typeof definitions>;
    // Exercise a narrowed schema on an executable route. Skills are unsupported,
    // so their narrowed definitions must stay absent rather than reappear unfiltered.
    const ast = tools.find(tool => tool.function.name === 'ast_grep')!;
    ast.function.parameters = { type: 'object', properties: {
      pattern: { type: 'string', enum: ['console.log($$$ARGS)'] },
    }, required: ['pattern'] };
    ast.function.description = 'Scoped structural search';
    const requestTool = mock(async (request: { toolName: string }) => request.toolName === 'web_fetch'
      ? { result: 'Web request denied by Macro', isError: true, errorKind: 'permission', interrupt: false }
      : { result: 'frontend-result', interrupt: false });
    const config = __testables.buildSessionToolConfig({
      request_id: 'request', model_id: 'model', messages: [], allowed_tool_ids: allowed, tools,
    }, { controlChannel: { requestTool } as unknown as BridgeControlChannel });
    const expected = ['apply_patch', 'ast_grep', ...(enabled ? ['web_fetch'] : [])].sort();
    expect(config.tools!.map(tool => tool.name).sort()).toEqual(expected);
    expect([...config.availableTools!].sort()).toEqual(expected);
    const sdkAst = config.tools!.find(tool => tool.name === 'ast_grep')!;
    expect(sdkAst.parameters).toEqual(ast.function.parameters);
    expect(sdkAst.description).toBe(ast.function.description);
    const args = { pattern: 'console.log($$$ARGS)' };
    await expect(sdkAst.handler(args, invocation('ast_grep', args))).resolves.toBe('frontend-result');
    expect(requestTool).toHaveBeenLastCalledWith(expect.objectContaining({ toolName: 'ast_grep', args }));
    if (enabled) {
      const web = config.tools!.find(tool => tool.name === 'web_fetch')!;
      await expect(web.handler({ url: 'https://example.invalid' }, invocation('web_fetch'))).resolves.toMatchObject({
        resultType: 'denied', textResultForLlm: 'Web request denied by Macro',
      });
    }
    const skill = tools.find(tool => tool.function.name === 'skill_activate')!;
    expect(skill.function.parameters).toMatchObject({ properties: { skill_id: { enum: ['approved-skill'] } } });
    const permission = (name: string) => config.onPermissionRequest!({ kind: 'custom-tool', toolName: name } as PermissionRequest, { sessionId: 'session' });
    expect(await permission('web_fetch')).toEqual({ kind: enabled ? 'approved' : 'denied-no-approval-rule-and-could-not-request-from-user' });
    expect(await permission('ast_grep')).toEqual({ kind: 'approved' });
    for (const id of ['skill_activate', 'skill_read_resource', 'skill_run_script', 'write', 'edit']) {
      expect(await permission(id)).toEqual({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' });
    }
    expect(await config.onPermissionRequest!({ kind: 'shell' } as PermissionRequest, { sessionId: 'session' })).toEqual({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' });
  });

  it('requires both the supplied catalogue and the allowlist, rejecting ambiguous definitions', () => {
    const base = { model_id: 'model', messages: [] };
    expect(__testables.buildMacroTools({ ...base, allowed_tool_ids: ['web_fetch'] })).toEqual([]);
    expect(__testables.buildMacroTools({ ...base, allowed_tool_ids: ['web_fetch'], tools: [] })).toEqual([]);
    expect(__testables.buildMacroTools({ ...base, allowed_tool_ids: [], tools: definitions(['web_fetch']) })).toEqual([]);
    expect(__testables.buildMacroTools({ ...base, allowed_tool_ids: ['web_fetch', 'web_fetch'], tools: definitions(['web_fetch']) })).toHaveLength(1);
    expect(() => __testables.buildMacroTools({ ...base, allowed_tool_ids: ['web_fetch'], tools: definitions(['web_fetch', 'web_fetch']) })).toThrow('Duplicate Macro tool web_fetch');
    expect(() => __testables.buildMacroTools({ ...base, allowed_tool_ids: ['web_fetch'], tools: [{ type: 'function', function: { name: 'web_fetch', parameters: null } }] })).toThrow('Invalid Macro schema');
    expect(__testables.buildMacroTools({ ...base, allowed_tool_ids: ['unknown'], tools: [{ type: 'function', function: { name: 'unknown', parameters: {} } }] })).toEqual([]);
  });

  it('combines scoped Macro and MCP tools in the SDK session without restoring excluded tools', async () => {
    const name = 'mcp__fixture__read';
    const schema = { type: 'object', properties: { query: { type: 'string', enum: ['approved'] } }, required: ['query'] };
    const requestTool = mock(async () => ({ result: 'mcp-result', interrupt: false }));
    const config = __testables.buildSessionToolConfig({
      model_id: 'model', messages: [],
      allowed_tool_ids: ['read_file', 'web_fetch', 'skill_run_script', name, 'mcp__fixture__missing'],
      tools: [...definitions(['read_file', 'skill_run_script']),
        { type: 'function', function: { name, description: 'Scoped MCP', parameters: schema } },
        { type: 'function', function: { name: 'mcp__fixture__denied', parameters: schema } }],
    }, { controlChannel: { requestTool } as unknown as BridgeControlChannel });
    expect(config.tools!.map(tool => tool.name).sort()).toEqual([name, 'read_file'].sort());
    expect([...config.availableTools!].sort()).toEqual([name, 'read_file'].sort());
    const mcp = config.tools!.find(tool => tool.name === name)!;
    expect(mcp.parameters).toEqual(schema);
    const args = { query: 'approved' };
    await expect(mcp.handler(args, invocation(name, args))).resolves.toBe('mcp-result');
    expect(requestTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: name, args }));
    for (const toolName of [name, 'read_file', 'web_fetch', 'skill_run_script', 'mcp__fixture__missing', 'mcp__fixture__denied']) {
      expect(await config.onPermissionRequest!({ kind: 'custom-tool', toolName } as PermissionRequest, { sessionId: 'session' }))
        .toEqual({ kind: [name, 'read_file'].includes(toolName) ? 'approved' : 'denied-no-approval-rule-and-could-not-request-from-user' });
    }
  });

  it('routes native AgSDL tools through the frontend relay with their scoped arguments', async () => {
    const ids = ['agsdl_get', 'agsdl_update'];
    const tools = collectAllowedTools({
      allowedTools: new Set(ids), enableWebFetch: false, enableWebSearch: false,
    });
    const requestTool = mock(async (request: { toolName: string }) => request.toolName === 'agsdl_update'
      ? { result: 'Draft is locked', isError: true, errorKind: 'permission', interrupt: false }
      : { result: '{"revision":"revision-1"}', interrupt: false });
    const config = __testables.buildSessionToolConfig({
      request_id: 'request-agsdl', model_id: 'model', messages: [],
      allowed_tool_ids: ids, tools,
    }, { controlChannel: { requestTool } as unknown as BridgeControlChannel });
    expect(config.tools!.map(tool => tool.name)).toEqual(ids);
    expect([...config.availableTools!]).toEqual(ids);

    const readArgs = { plan_id: 'plan-1', target_branch: 'develop' };
    const updateArgs = { ...readArgs, expected_revision: 'revision-1', source: '{}' };
    await expect(config.tools![0].handler(readArgs, invocation('agsdl_get', readArgs)))
      .resolves.toBe('{"revision":"revision-1"}');
    await expect(config.tools![1].handler(updateArgs, invocation('agsdl_update', updateArgs)))
      .resolves.toMatchObject({ resultType: 'denied', textResultForLlm: 'Draft is locked' });
    expect(requestTool.mock.calls.map(([request]) => request)).toEqual([
      expect.objectContaining({ toolName: 'agsdl_get', args: readArgs, requestId: 'request-agsdl' }),
      expect.objectContaining({ toolName: 'agsdl_update', args: updateArgs, requestId: 'request-agsdl' }),
    ]);
    expect(await config.onPermissionRequest!({ kind: 'custom-tool', toolName: 'agsdl_get' } as PermissionRequest, { sessionId: 'session' }))
      .toEqual({ kind: 'approved' });
    expect(await config.onPermissionRequest!({ kind: 'custom-tool', toolName: 'agsdl_update' } as PermissionRequest, { sessionId: 'session' }))
      .toEqual({ kind: 'approved' });
  });

  it('keeps preview controls scoped to the turn and relays a revoked interaction as denied', async () => {
    const ids = ['preview_snapshot', 'preview_act'];
    const requestTool = mock(async (call: { toolName: string }) => call.toolName === 'preview_snapshot'
      ? { result: 'Page summary', interrupt: false }
      : { result: 'Preview stopped', isError: true, errorKind: 'permission', interrupt: false });
    const options = { controlChannel: { requestTool } as unknown as BridgeControlChannel };
    const request = {
      request_id: 'preview-turn', model_id: 'model', messages: [], allowed_tool_ids: ids,
      tools: collectAllowedTools({ allowedTools: new Set(ids), enableWebFetch: false, enableWebSearch: false }),
    };
    const readOnly = __testables.buildSessionToolConfig({ ...request, allowed_tool_ids: ['preview_snapshot'] }, options);
    expect([...readOnly.availableTools!]).toEqual(['preview_snapshot']);
    expect(__testables.inferMacroMode(['preview_snapshot'])).toBe('Implement');
    const [snapshot, act] = __testables.buildMacroTools(request, options);
    await expect(snapshot.handler({}, invocation(snapshot.name))).resolves.toBe('Page summary');
    const args = { kind: 'click', reference: 'control-1' };
    await expect(act.handler(args, invocation(act.name, args))).resolves.toMatchObject({
      resultType: 'denied', textResultForLlm: 'Preview stopped',
    });
    expect(requestTool.mock.calls.map(([call]) => call)).toEqual([
      expect.objectContaining({ requestId: 'preview-turn', toolName: 'preview_snapshot', args: {} }),
      expect.objectContaining({ requestId: 'preview-turn', toolName: 'preview_act', args }),
    ]);
  });

  it('relays discovery tools while withholding the large catalog from the SDK session', async () => {
    const requestTool = mock(async () => ({ result: 'found', interrupt: false }));
    const hidden = 'mcp__fixture__hidden';
    const config = __testables.buildSessionToolConfig({
      model_id: 'model', messages: [],
      allowed_tool_ids: ['mcp_search', 'mcp_call'],
      tools: [...mcpDiscoveryToolShapes, { type: 'function', function: { name: hidden, description: 'Hidden', parameters: { type: 'object' } } }],
    }, { controlChannel: { requestTool } as unknown as BridgeControlChannel });
    expect(config.tools!.map(tool => tool.name)).toEqual(['mcp_search', 'mcp_call']);
    const search = config.tools!.find(tool => tool.name === 'mcp_search')!;
    await expect(search.handler({ query: 'docs' }, invocation('mcp_search'))).resolves.toBe('found');
    expect(requestTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'mcp_search', args: { query: 'docs' } }));
  });

  it('dispatches every advertised SDK tool to a frontend, local source, or tool-host route', async () => {
    const ids = filterCopilotSupportedToolIds(MACRO_TOOL_REGISTRY.map(entry => entry.id));
    const requestTool = mock(async () => ({ result: 'relayed', interrupt: false }));
    const tools = __testables.buildMacroTools({ model_id: 'model', messages: [], allowed_tool_ids: ids, tools: definitions(ids) }, {
      controlChannel: { requestTool } as unknown as BridgeControlChannel,
    });
    expect(tools.map(tool => tool.name)).toEqual(ids);
    const local = new Set(['mark_source_passage', 'read_sources', 'edit_source_passage']);
    for (const tool of tools) {
      requestTool.mockClear();
      const result = await tool.handler({}, invocation(tool.name));
      if (__testables.isFrontendRelayToolId(tool.name, true)) {
        expect(result).toBe('relayed');
        expect(requestTool).toHaveBeenCalledTimes(1);
        expect(requestTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: tool.name, args: {} }));
      } else if (local.has(tool.name)) {
        if (tool.name === 'read_sources') expect(JSON.parse(String(result))).toEqual({ total: 0, passages: [] });
        if (tool.name === 'mark_source_passage') expect(result).toBe('Error executing mark_source_passage: mark_source_passage requires both title and passage.');
        if (tool.name === 'edit_source_passage') expect(result).toBe('Error executing edit_source_passage: edit_source_passage requires citation_id and action.');
        expect(requestTool).not.toHaveBeenCalled();
      } else {
        expect(['git_status', 'git_log', 'git_diff']).toContain(tool.name);
        expect(result).toBe(`Error executing ${tool.name}: No workspace is configured for this Copilot request.`);
      }
    }
  });

  it('relays private access in Chat and returns only the frontend status', async () => {
    const ids = ['request_secret'];
    const requestTool = mock(async () => ({ result: 'The authenticated MCP call completed.', interrupt: false }));
    const [tool] = __testables.buildMacroTools({ model_id: 'model', messages: [], allowed_tool_ids: ids, tools: definitions(ids) }, {
      controlChannel: { requestTool } as unknown as BridgeControlChannel,
    });
    const args = {
      reason: 'Read the catalogue status',
      fields: [{ name: 'API_KEY', label: 'Catalogue API key' }],
      destination: { kind: 'mcp_call', server_id: 'catalogue', tool_name: 'read_status', arguments: {} },
    };
    expect(__testables.inferMacroMode(ids)).toBe('Chat');
    await expect(tool.handler(args, invocation(tool.name, args))).resolves.toBe('The authenticated MCP call completed.');
    expect(requestTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'request_secret', args }));
  });
});
