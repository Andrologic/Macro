import { describe, expect, it } from 'bun:test';
import { getToolModePolicy } from '../services/toolModePolicy';
import {
  filterCopilotSupportedToolIds,
  MACRO_TOOL_REGISTRY,
  requireMacroToolRegistryEntry,
  type JsonSchema,
  toCopilotFunctionToolShape,
  toFunctionToolShape,
} from './macroToolRegistry';

const schemaType = (schema: JsonSchema | undefined): string | undefined =>
  schema && 'type' in schema ? schema.type : undefined;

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
    'list',
    'read',
    'write',
    'edit',
    'delete',
    'apply_patch',
    'glob',
    'grep',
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
        plan_id: { type: 'string' },
        target_branch: { type: 'string' },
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

    for (const toolId of ['ast_grep', 'git_status', 'terminal_run', 'question']) {
      expect(requireMacroToolRegistryEntry(toolId).copilot?.overridesBuiltInTool).toBeUndefined();
    }
  });

  it('keeps default function tool shapes provider-neutral', () => {
    const shape = toFunctionToolShape(requireMacroToolRegistryEntry('grep'));

    expect(shape.function.name).toBe('grep');
    expect(shape.overridesBuiltInTool).toBeUndefined();
  });

  it('does not expose internal empty-string validation metadata to providers', () => {
    const shape = toFunctionToolShape(requireMacroToolRegistryEntry('write'));
    expect(JSON.stringify(shape.function.parameters)).not.toContain('allowEmpty');
  });

  it('adds Copilot override metadata only for marked tool shapes', () => {
    const grepShape = toCopilotFunctionToolShape(requireMacroToolRegistryEntry('grep'));
    const webFetchShape = toCopilotFunctionToolShape(requireMacroToolRegistryEntry('web_fetch'));
    const gitShape = toCopilotFunctionToolShape(requireMacroToolRegistryEntry('git_status'));

    expect(grepShape.overridesBuiltInTool).toBe(true);
    expect(webFetchShape.overridesBuiltInTool).toBe(true);
    expect(gitShape.overridesBuiltInTool).toBeUndefined();
  });

  it('registers the delete workspace tool', () => {
    expect(() => requireMacroToolRegistryEntry('delete')).not.toThrow();
  });

  it('publishes optimistic revision guards for every workspace mutation', () => {
    for (const toolId of ['write', 'edit', 'delete']) {
      const parameters = requireObjectParameters(toolId);
      expect(schemaType(parameters.properties?.expected_revision)).toBe('string');
    }

    const patchParameters = requireObjectParameters('apply_patch');
    const revisions = patchParameters.properties?.expected_revisions;
    expect(schemaType(revisions)).toBe('object');
    if (revisions && 'type' in revisions && revisions.type === 'object') {
      expect(revisions.additionalProperties).toMatchObject({ type: 'string' });
    }
  });

  it('publishes bounded, resumable arguments for workspace read tools', () => {
    for (const toolId of ['list', 'glob', 'grep', 'ast_grep', 'git_status', 'git_log'] as const) {
      const parameters = requireObjectParameters(toolId);
      expect(schemaType(parameters.properties?.limit)).toBe('number');
      expect(schemaType(parameters.properties?.cursor)).toBe('string');
    }

    const read = requireObjectParameters('read');
    expect(schemaType(read.properties?.max_lines)).toBe('number');
    expect(schemaType(read.properties?.cursor)).toBe('string');

    const diff = requireObjectParameters('git_diff');
    expect(diff.properties?.mode).toMatchObject({
      type: 'string',
      enum: ['patch', 'stat', 'name_only'],
    });
    expect(schemaType(diff.properties?.require_complete)).toBe('boolean');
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
        'plan_get',
        'strategy_generate',
        'ast_grep',
        'git_status',
        'terminal_run',
      ])
    ).toEqual([
      'read_file',
      'plan_get',
      'strategy_generate',
      'ast_grep',
      'git_status',
      'terminal_run',
    ]);
  });

  it('keeps the Rust tool policy aligned with the frontend fallback policy', async () => {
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
      expect(rustPolicies[mode].sort()).toEqual(
        [...getToolModePolicy(mode).allowedToolIds].sort(),
      );
    }
  });
});
