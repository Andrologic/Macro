import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import viteConfig, { connectPreproductionOrigin, isMacroPilotValidatorsImport, isPathInside, validatePublicSecretFiles } from './vite.config';

it('embeds a dedicated HTTPS relay only for explicit preproduction builds', async () => {
  if (typeof viteConfig !== 'function') throw new Error('Expected Vite config factory');
  const key = 'import.meta.env.VITE_MACRO_CONNECT_PREPRODUCTION_ORIGIN';
  const previous = process.env.MACRO_CONNECT_PREPRODUCTION_ORIGIN;
  try {
    process.env.MACRO_CONNECT_PREPRODUCTION_ORIGIN = 'https://pilot.test';
    const config = await viteConfig({ command: 'build', mode: 'macro-preproduction' });
    expect(config.define?.[key]).toBe('"https://pilot.test"');
    const release = await viteConfig({ command: 'build', mode: 'production' });
    expect(release.define?.[key]).toBe('""');
    for (const origin of [undefined, '', 'http://pilot.test', 'https://user@pilot.test', 'https://pilot.test/',
      'https://pilot.test:443', 'https://pilot.test:8444', 'https://pilot.test#x', 'https://pilot.test?key=value',
      'https://127.0.0.1', 'https://localhost', 'https://-invalid.test', 'https://pilot.test\n']) {
      expect(() => connectPreproductionOrigin('macro-preproduction', origin)).toThrow('HTTPS origin');
    }
  } finally {
    if (previous === undefined) delete process.env.MACRO_CONNECT_PREPRODUCTION_ORIGIN;
    else process.env.MACRO_CONNECT_PREPRODUCTION_ORIGIN = previous;
  }
});

it('limits the opt-in task agent to development and dedicated pilot builds', async () => {
  if (typeof viteConfig !== 'function') throw new Error('Expected Vite config factory');
  const flag = 'import.meta.env.VITE_MACRO_TASK_AGENT';
  const previous = process.env.VITE_MACRO_TASK_AGENT;
  try {
    process.env.VITE_MACRO_TASK_AGENT = '1';
    expect((await viteConfig({ command: 'build', mode: 'production' })).define?.[flag]).toBe('""');
    expect((await viteConfig({ command: 'serve', mode: 'development' })).define?.[flag]).toBe('"1"');
  } finally {
    if (previous === undefined) delete process.env.VITE_MACRO_TASK_AGENT;
    else process.env.VITE_MACRO_TASK_AGENT = previous;
  }
});

it('assigns shared startup helpers and deferred modules to their designated chunks', async () => {
  if (typeof viteConfig !== 'function') throw new Error('Expected Vite config factory');
  const config = await viteConfig({ command: 'build', mode: 'production' });
  const output = config.build?.rollupOptions?.output;
  if (!output || Array.isArray(output) || typeof output.manualChunks !== 'function') {
    throw new Error('Expected the production chunk selector');
  }
  const graph = { getModuleIds: () => [][Symbol.iterator](), getModuleInfo: () => null };
  expect(output.manualChunks('\0vite/preload-helper.js', graph)).toBe('utils-vendor');
  expect(output.manualChunks('\0macro-pilot-schema-validators', graph)).toBe('pilot-schema-validators');
  expect(output.manualChunks('/fixture/src/services/macroPilot/contentValidators.generated.js', graph)).toBe('nativeClient-content-validation');
  expect(output.manualChunks('/fixture/src/services/macroPilot/macroServerShape.generated.mjs', graph)).toBe('macro-server-schema');
  expect(output.manualChunks('/fixture/src/vendor/agsdl/v0.4/reader.mjs', graph)).toBe('agsdl-reader');
  expect(output.manualChunks('/fixture/src/i18n/locales/segments/agsdl-fr.json', graph)).toBe('agsdl-locale-fr');
  expect(output.manualChunks('/fixture/src/services/markdownRenderProjection.ts', graph)).toBe('markdown-render-projection');
  for (const service of ['architectGitFlowService', 'architectPlanArtifactService', 'architectPlanService']) {
    expect(output.manualChunks(`/fixture/src/services/${service}.ts`, graph)).toBe('architect-plan');
  }
});

it('publishes only explicit public Vite values and excludes bridge tokens from builds', async () => {
  if (typeof viteConfig !== 'function') throw new Error('Expected Vite config factory');
  const previous = {
    auth: process.env.VITE_REMOTE_AUTH_TOKEN,
    apiSecret: process.env.VITE_REMOTE_API_SECRET,
    backendToken: process.env.VITE_REMOTE_BACKEND_TOKEN,
    bridge: process.env.VITE_TAURI_BROWSER_BRIDGE_TOKEN,
    base: process.env.VITE_REMOTE_API_BASE_URL,
    demo: process.env.VITE_MACRO_DEMO,
    bridgePort: process.env.VITE_TAURI_BROWSER_BRIDGE_PORT,
  };
  process.env.VITE_REMOTE_AUTH_TOKEN = 'bundle-secret-sentinel';
  process.env.VITE_REMOTE_API_SECRET = 'api-secret-sentinel';
  process.env.VITE_REMOTE_BACKEND_TOKEN = 'backend-secret-sentinel';
  process.env.VITE_TAURI_BROWSER_BRIDGE_TOKEN = 'bridge-secret-sentinel';
  process.env.VITE_REMOTE_API_BASE_URL = 'http://127.0.0.1:8787';
  process.env.VITE_MACRO_DEMO = '1';
  process.env.VITE_TAURI_BROWSER_BRIDGE_PORT = '1449';
  try {
    const config = await viteConfig({ command: 'build', mode: 'production' });
    expect(config.envPrefix).toBe('__MACRO_NO_PUBLIC_ENV__');
    const defines = config.define ?? {};
    expect(defines['import.meta.env.VITE_REMOTE_API_BASE_URL']).toBe('"http://127.0.0.1:8787"');
    expect(defines['import.meta.env.VITE_REMOTE_AUTH_TOKEN']).toBeUndefined();
    expect(defines['import.meta.env.VITE_REMOTE_API_SECRET']).toBeUndefined();
    expect(defines['import.meta.env.VITE_REMOTE_BACKEND_TOKEN']).toBeUndefined();
    expect(defines['import.meta.env.VITE_TAURI_BROWSER_BRIDGE_TOKEN']).toBe('""');
    expect(defines['import.meta.env.VITE_MACRO_DEMO']).toBe('""');
    expect(defines['import.meta.env.VITE_TAURI_BROWSER_BRIDGE_PORT']).toBe('undefined');

    const devConfig = await viteConfig({ command: 'serve', mode: 'development' });
    expect(devConfig.define?.['import.meta.env.VITE_MACRO_DEMO']).toBe('"1"');
    expect(devConfig.define?.['import.meta.env.VITE_TAURI_BROWSER_BRIDGE_PORT']).toBe('"1449"');
    expect(devConfig.define?.['import.meta.env.VITE_TAURI_BROWSER_BRIDGE_TOKEN'])
      .toBe('"bridge-secret-sentinel"');
    delete process.env.VITE_TAURI_BROWSER_BRIDGE_PORT;
    const defaultConfig = await viteConfig({ command: 'serve', mode: 'development' });
    expect(defaultConfig.define?.['import.meta.env.VITE_TAURI_BROWSER_BRIDGE_PORT']).toBe('undefined');
  } finally {
    for (const [key, value] of Object.entries({
      VITE_REMOTE_AUTH_TOKEN: previous.auth,
      VITE_REMOTE_API_SECRET: previous.apiSecret,
      VITE_REMOTE_BACKEND_TOKEN: previous.backendToken,
      VITE_TAURI_BROWSER_BRIDGE_TOKEN: previous.bridge,
      VITE_REMOTE_API_BASE_URL: previous.base,
      VITE_MACRO_DEMO: previous.demo,
      VITE_TAURI_BROWSER_BRIDGE_PORT: previous.bridgePort,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

const tempDirs: string[] = [];

describe('isPathInside', () => {
  it('recognizes descendants using the host path separator', () => {
    const root = join(tmpdir(), 'macro-parser');

    expect(isPathInside(root, join(root, 'src', 'parse.ts'))).toBe(true);
    expect(isPathInside(root, join(tmpdir(), 'macro-parser-sibling', 'parse.ts'))).toBe(false);
  });
});

describe('isMacroPilotValidatorsImport', () => {
  it('recognizes protocol imports carrying a Vite HMR query', () => {
    const importer = `${join(import.meta.dir, 'src/services/macroPilot/protocol.ts')}?t=123`;

    expect(isMacroPilotValidatorsImport('./schemaValidators', importer)).toBe(true);
  });
});

describe('validatePublicSecretFiles', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('allows builds when no prohibited secret files exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'macro-vite-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'public'));
    writeFileSync(join(root, 'public', 'logo.svg'), '<svg />');

    expect(() => validatePublicSecretFiles(root)).not.toThrow();
  });

  it('rejects legacy ai-keys files in public', () => {
    const root = mkdtempSync(join(tmpdir(), 'macro-vite-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'public'));
    writeFileSync(join(root, 'public', 'ai-keys.local.json'), '{"providers":{}}');

    expect(() => validatePublicSecretFiles(root)).toThrow(/public/);
  });
});
