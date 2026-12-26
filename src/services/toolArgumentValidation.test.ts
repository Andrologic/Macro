import { describe, expect, it } from 'bun:test';
import { requireMacroToolRegistryEntry } from '../shared/macroToolRegistry';
import {
  formatToolArgumentValidationError,
  validateToolArguments,
} from './toolArgumentValidation';

describe('tool argument validation', () => {
  it('rejects a missing required ETag before executing config_patch', () => {
    const schema = requireMacroToolRegistryEntry('config_patch').parameters;
    const issues = validateToolArguments({ document: 'tools', patch: [] }, schema);

    expect(issues).toEqual([
      { path: '$.expected_etag', message: 'required value is missing' },
    ]);
    expect(formatToolArgumentValidationError('config_patch', issues)).toContain(
      '$.expected_etag required value is missing',
    );
  });

  it('rejects wrong types and enum values', () => {
    const schema = requireMacroToolRegistryEntry('config_patch').parameters;
    const issues = validateToolArguments(
      { document: 'other', expected_etag: 42, patch: [] },
      schema,
    );

    expect(issues).toEqual([
      {
        path: '$.document',
        message: 'expected one of: runtime, settings, agents, providers, tools, skills, git',
      },
      { path: '$.expected_etag', message: 'expected string, received number' },
    ]);
  });

  it('allows an empty required value only where the schema says so', () => {
    const schema = { type: 'object' as const, required: ['path', 'content'], properties: {
      path: { type: 'string' as const }, content: { type: 'string' as const, allowEmpty: true },
    } };

    expect(validateToolArguments({ path: 'empty.txt', content: '' }, schema)).toEqual([]);
    expect(validateToolArguments({ path: '', content: '' }, schema)).not.toEqual([]);
  });

  it('reports an empty required identifier once', () => {
    const issues = validateToolArguments(
      { url: '' },
      requireMacroToolRegistryEntry('web_fetch').parameters,
    );

    expect(issues).toEqual([{ path: '$.url', message: 'required value is missing' }]);
  });

  it('rejects empty required URLs, files, and identifiers', () => {
    for (const [toolName, args] of [
      ['web_fetch', { url: '' }],
      ['read_file', { file: '' }],
      ['skill_activate', { skill_id: '' }],
    ] as const) {
      expect(
        validateToolArguments(args, requireMacroToolRegistryEntry(toolName).parameters),
      ).not.toEqual([]);
    }
  });

  it('rejects whitespace-only required identifiers and commands by default', () => {
    for (const [toolName, args] of [
      ['skill_activate', { skill_id: '   ' }],
      ['terminal_run', { session_id: 'session', command: '\t' }],
    ] as const) {
      expect(
        validateToolArguments(args, requireMacroToolRegistryEntry(toolName).parameters),
      ).not.toEqual([]);
    }
  });
});
