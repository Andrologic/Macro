import { describe, expect, it } from 'bun:test';
import { getToolModePolicy } from '../services/toolModePolicy';
import {
  filterCopilotSupportedToolIds,
  MACRO_TOOL_REGISTRY,
  requireMacroToolRegistryEntry,
  toCopilotFunctionToolShape,
  toFunctionToolShape,
} from './macroToolRegistry';

const requireObjectParameters = (toolId: string) => {
  const parameters = requireMacroToolRegistryEntry(toolId).parameters;
  if (!('type' in parameters) || parameters.type !== 'object') {
    throw new Error(`Expected ${toolId} to use an object schema`);
  }
  return parameters;
};

const extractRustPolicyToolIds = (
  source: string,
  functionName: string,
): string[] => {
  const match = source.match(
    new RegExp(
      `fn\\s+${functionName}\\(\\)\\s*->\\s*&'static\\s*\\[&'static\\s*str\\]\\s*\\{\\s*&\\[(.*?)\\]\\s*\\}`,
      's',
    ),
  );

  if (!match?.[1]) {
    throw new Error(`Unable to extract Rust tool policy for ${functionName}`);
  }

  return Array.from(match[1].matchAll(/"([^"]+)"/g), (entry) => entry[1]);
};

describe('macroToolRegistry', () => {
  const copilotBuiltInOverrideToolIds = [
    'web_fetch',
    'read_file',
  ];

  it('exposes revision-guarded AgSDL authoring only in Architect across providers', () => {
    for (const id of ['agsdl_get', 'agsdl_update']) {
      expect(getToolModePolicy('Architect').allowedToolIds).toContain(id);
      expect(getToolModePolicy('Chat').allowedToolIds).not.toContain(id);
      expect(getToolModePolicy('Implement').allowedToolIds).not.toContain(id);
      expect(filterCopilotSupportedToolIds([id])).toEqual([id]);
    }
    for (const id of ['agsdl_get', 'agsdl_update']) {
      expect(requireObjectParameters(id).properties).toMatchObject({
        blueprint_id: { type: 'string' },
      });
    }
    expect(requireObjectParameters('agsdl_update').required).toEqual(['expected_revision']);
    expect(requireObjectParameters('agsdl_update').properties?.design_json).toMatchObject({ type: 'string', description: expect.stringContaining('0.3/0.4') });
    expect(requireObjectParameters('agsdl_update').properties?.display_json).toMatchObject({ type: 'string', description: expect.stringContaining('0.3/0.4') });
    expect(requireObjectParameters('agsdl_get').required).toEqual([]);
    expect(requireObjectParameters('agsdl_get').properties?.section).toMatchObject({
      enum: ['files', 'file', 'project_settings', 'project_diagnostics', 'outline', 'outline_entry', 'source', 'guide', 'report', 'design', 'display', 'models', 'annex_ids', 'error'],
      description: expect.stringContaining('native harness catalogue for 0.3 and 0.4'),
    });
    for (const key of ['offset', 'limit', 'report_index', 'entry_index']) expect(requireObjectParameters('agsdl_get').properties?.[key]).toMatchObject({ type: 'number' });
    expect(requireObjectParameters('agsdl_get').properties?.file_path).toMatchObject({ type: 'string' });
    expect(requireObjectParameters('agsdl_update').properties?.file_operations).toMatchObject({
      type: 'array',
      items: { required: ['op', 'file'], properties: { op: { enum: ['set', 'remove', 'write', 'remove_file'] } } },
    });
    expect(requireObjectParameters('agsdl_update').properties?.macro_settings).toMatchObject({
      type: 'object',
      properties: { hidden_agent_ids: { type: 'array' }, entry_message_hint: { type: 'string' } },
    });
    expect(requireObjectParameters('agsdl_get').properties?.cursor).toMatchObject({ type: 'string' });
    expect(requireObjectParameters('agsdl_get').properties?.expected_revision).toMatchObject({ type: 'string' });
  });

  it('contains unique ids', () => {
    const ids = MACRO_TOOL_REGISTRY.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('covers every frontend mode policy tool id', () => {
    const modes = ['Chat', 'Architect', 'Implement'] as const;

    for (const mode of modes) {
      for (const toolId of getToolModePolicy(mode).allowedToolIds) {
        expect(() => requireMacroToolRegistryEntry(toolId)).not.toThrow();
      }
    }
  });

  it('marks tools that shadow Copilot built-ins as explicit overrides', () => {
    for (const toolId of copilotBuiltInOverrideToolIds) {
      expect(requireMacroToolRegistryEntry(toolId).copilot?.overridesBuiltInTool).toBe(true);
    }

    for (const toolId of ['agsdl_get', 'terminal_run', 'question']) {
      expect(requireMacroToolRegistryEntry(toolId).copilot?.overridesBuiltInTool).toBeUndefined();
    }
  });

  it('keeps default function tool shapes provider-neutral', () => {
    const shape = toFunctionToolShape(requireMacroToolRegistryEntry('read_file'));

    expect(shape.function.name).toBe('read_file');
    expect(shape.overridesBuiltInTool).toBeUndefined();
  });

  it('does not expose internal empty-string validation metadata to providers', () => {
    const shape = toFunctionToolShape({ id: 'fixture', description: 'Fixture', parameters: {
      type: 'object', properties: { content: { type: 'string', allowEmpty: true } },
    } });
    expect(JSON.stringify(shape.function.parameters)).not.toContain('allowEmpty');
  });

  it('adds Copilot override metadata only for marked tool shapes', () => {
    const readShape = toCopilotFunctionToolShape(requireMacroToolRegistryEntry('read_file'));
    const webFetchShape = toCopilotFunctionToolShape(requireMacroToolRegistryEntry('web_fetch'));
    const questionShape = toCopilotFunctionToolShape(requireMacroToolRegistryEntry('question'));

    expect(readShape.overridesBuiltInTool).toBe(true);
    expect(webFetchShape.overridesBuiltInTool).toBe(true);
    expect(questionShape.overridesBuiltInTool).toBeUndefined();
  });

  it('keeps project identity out of the agent terminal contract', () => {
    const terminal = requireMacroToolRegistryEntry('terminal_create_session');

    const { parameters } = terminal;
    expect('type' in parameters && parameters.type).toBe('object');
    if (!('type' in parameters) || parameters.type !== 'object') {
      throw new Error('Expected terminal_create_session to use an object schema');
    }
    expect(parameters.required).toEqual([]);
    expect(parameters.properties).toHaveProperty('cwd');
    expect(parameters.properties).not.toHaveProperty('project_id');
    expect(terminal.description).toContain('independent');
  });

  it('filters Copilot tools to the currently supported Macro runtime surface', () => {
    expect(
      filterCopilotSupportedToolIds([
        'read_file',
        'retired_tool',
        'git_status',
        'terminal_run',
      ])
    ).toEqual([
      'read_file',
      'terminal_run',
    ]);
  });

  it('keeps the Rust tool policy aligned, apart from the file and Git tools of the headless kernel', async () => {
    const rustPolicySource = await Bun.file(
      new URL('../../src-tauri/src/core/tool_policy.rs', import.meta.url),
    ).text();
    const rustPolicies = {
      Chat: extractRustPolicyToolIds(rustPolicySource, 'chat_allowed_tool_ids'),
      Architect: extractRustPolicyToolIds(
        rustPolicySource,
        'architect_allowed_tool_ids',
      ),
      Implement: extractRustPolicyToolIds(
        rustPolicySource,
        'implement_allowed_tool_ids',
      ),
    } as const;

    for (const mode of ['Chat', 'Architect', 'Implement'] as const) {
      const allowed: string[] = getToolModePolicy(mode).allowedToolIds;
      const nativeOnly = rustPolicies[mode].filter(id => !allowed.includes(id));
      expect(allowed.filter(id => !rustPolicies[mode].includes(id))).toEqual([]);
      expect(nativeOnly.filter(id => !/^(?:list|read|glob|grep|ast_grep|write|edit|delete|apply_patch|git_\w+)$/.test(id))).toEqual([]);
    }
  });
});
