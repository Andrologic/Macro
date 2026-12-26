import { describe, expect, it } from 'bun:test';
import type { MCPServer } from '../../types';
import {
  buildMCPToolId,
  collectMCPEnvSecretRefs,
  formatMCPArgsForEdit,
  mcpEntriesForEdit,
  normalizeMCPServer,
  parseMCPArgs,
  parsePastedMCPEntries,
  resolveMCPEntries,
  selectInjectableMCPToolIds,
  toMCPFunctionToolShape,
} from './index';

describe('MCP domain helpers', () => {
  it('builds stable namespaced tool ids and normalizes server tools', () => {
    expect(buildMCPToolId('GitHub Server', 'issues/list')).toBe(
      'mcp__github_server__issues_list'
    );

    const server = normalizeMCPServer({
      id: 'GitHub Server',
      name: 'GitHub Server',
      category: 'development',
      status: 'online',
      description: 'GitHub MCP',
      icon: 'server',
      config: { enabled: true },
      tools: [
        {
          id: '',
          serverId: '',
          name: 'issues/list',
        },
      ],
    });

    expect(server.id).toBe('github_server');
    expect(server.tools?.[0]).toMatchObject({
      id: 'mcp__github_server__issues_list',
      serverId: 'github_server',
      enabled: true,
      inputSchema: { type: 'object', properties: {} },
    });
  });

  it('displays simple arguments as text and preserves argument boundaries when editing', () => {
    expect(formatMCPArgsForEdit(['-y', 'server', '.'])).toBe('-y server .');
    expect(formatMCPArgsForEdit([])).toBe('');
    for (const args of [['--empty', ''], ['["literal"]'], ['one two', 'three']]) {
      expect(parseMCPArgs(formatMCPArgsForEdit(args))).toEqual(args);
    }
    expect(parseMCPArgs('["-y","server","."]')).toEqual(['-y', 'server', '.']);
    expect(parseMCPArgs('-y server .')).toEqual(['-y', 'server', '.']);
    const windowsArgs = [
      '--root',
      'C:\\Users\\Macro User\\My "Quoted" Project',
      '--label=hello world',
      'C:\\Program Files\\MCP\\server.exe',
    ];
    expect(parseMCPArgs(formatMCPArgsForEdit(windowsArgs))).toEqual(windowsArgs);
    expect(
      parseMCPArgs('--root "C:\\Program Files\\MCP\\server.exe" --label "hello world"')
    ).toEqual(['--root', 'C:\\Program Files\\MCP\\server.exe', '--label', 'hello world']);
  });

  it('preserves masked env secret refs', () => {
    const previousEnv = {
      API_TOKEN: 'macro-secret://mcp-env/github/API_TOKEN',
      DEBUG: '1',
    };
    const entries = mcpEntriesForEdit(previousEnv);
    expect(entries).toEqual([
      { key: 'API_TOKEN', value: '', stored: true },
      { key: 'DEBUG', value: '1' },
    ]);
    entries[1].value = '0';
    expect(resolveMCPEntries(entries, false, previousEnv)).toEqual({
      values: { ...previousEnv, DEBUG: '0' },
    });
    entries[0].value = 'replacement';
    expect(resolveMCPEntries(entries, false, previousEnv)).toEqual({
      values: { API_TOKEN: 'replacement', DEBUG: '0' },
    });
  });

  it('supports bulk paste and catches duplicate headers before any value is overwritten', () => {
    const entries = parsePastedMCPEntries('X-Project: docs=a\r\n\nx-project=docs-b', true)!;
    expect(entries).toEqual([{ key: 'X-Project', value: 'docs=a' }, { key: 'x-project', value: 'docs-b' }]);
    expect(resolveMCPEntries(entries, true)).toEqual({ index: 1, issue: 'duplicate' });
    expect(resolveMCPEntries([{ key: 'X Header', value: 'test' }], true)).toEqual({ index: 0, issue: 'invalid' });
    const env = parsePastedMCPEntries('MODE=dev\nmode=debug\nEMPTY=', false)!;
    expect(resolveMCPEntries(env, false)).toEqual({ values: { MODE: 'dev', mode: 'debug', EMPTY: '' } });
  });

  it('collects secret refs and converts MCP tools to function tools', () => {
    const servers: Record<string, MCPServer> = {
      github: {
        id: 'github',
        name: 'GitHub',
        category: 'development',
        status: 'online',
        description: 'GitHub MCP',
        icon: 'server',
        transport: {
          type: 'stdio',
          command: 'npx',
          env: { API_TOKEN: 'macro-secret://mcp-env/github/API_TOKEN' },
        },
        config: { enabled: true },
      },
    };

    expect(Array.from(collectMCPEnvSecretRefs(servers).values())).toEqual([
      { serverId: 'github', key: 'API_TOKEN' },
    ]);
    expect(
      toMCPFunctionToolShape({
        id: 'mcp__github__list_issues',
        serverId: 'github',
        name: 'list_issues',
        description: 'List issues',
        inputSchema: { type: 'object', properties: { state: { type: 'string' } } },
      })
    ).toMatchObject({
      type: 'function',
      function: {
        name: 'mcp__github__list_issues',
        parameters: { type: 'object', properties: { state: { type: 'string' } } },
      },
    });
  });

  it('selects injectable MCP tools only for compatible provider and agent contexts', () => {
    const enabledToolIds = ['mcp__github__list_issues'];

    expect(
      selectInjectableMCPToolIds({
        enabledToolIds,
        supportsNativeToolCalling: true,
        providerType: 'openai',
        mode: 'Chat',
      })
    ).toEqual(enabledToolIds);
    expect(
      selectInjectableMCPToolIds({
        enabledToolIds,
        supportsNativeToolCalling: false,
        providerType: 'openai',
        mode: 'Chat',
      })
    ).toEqual([]);
    expect(
      selectInjectableMCPToolIds({
        enabledToolIds,
        supportsNativeToolCalling: true,
        providerType: 'copilot',
        mode: 'Chat',
      })
    ).toEqual(enabledToolIds);
  });
});
