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

  it('allows empty required file content and replacement text', () => {
    const writeIssues = validateToolArguments(
      { path: 'empty.txt', content: '' },
      requireMacroToolRegistryEntry('write').parameters,
    );
    const editIssues = validateToolArguments(
      { path: 'file.txt', old_text: 'remove me', new_text: '' },
      requireMacroToolRegistryEntry('edit').parameters,
    );

    expect(writeIssues).toEqual([]);
    expect(editIssues).toEqual([]);
  });

  it('reports an empty required identifier once', () => {
    const issues = validateToolArguments(
      { url: '' },
      requireMacroToolRegistryEntry('web_fetch').parameters,
    );

    expect(issues).toEqual([{ path: '$.url', message: 'required value is missing' }]);
  });

  it('rejects empty required queries, URLs, paths, and search patterns', () => {
    for (const [toolName, args] of [
      ['web_fetch', { url: '' }],
      ['read', { path: '' }],
      ['write', { path: '', content: '' }],
      ['edit', { path: '', old_text: '', new_text: '' }],
      ['glob', { pattern: '' }],
      ['grep', { query: '' }],
    ] as const) {
      expect(
        validateToolArguments(args, requireMacroToolRegistryEntry(toolName).parameters),
      ).not.toEqual([]);
    }
  });

  it('rejects whitespace-only required identifiers and commands by default', () => {
    for (const [toolName, args] of [
      ['git_checkout', { branch_or_commit: '   ' }],
      ['git_merge', { branch_name: ' ', into_branch: 'develop' }],
      ['terminal_run', { session_id: 'session', command: '\t' }],
      ['plan_get', { plan_id: '  ' }],
    ] as const) {
      expect(
        validateToolArguments(args, requireMacroToolRegistryEntry(toolName).parameters),
      ).not.toEqual([]);
    }
  });
});
