import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { macroServerContract } from '../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { desktopServerContract } from '../src/services/macroPilot/macroServerContract';
import { generateMacroServerValidator, macroServerValidatorPath } from './generate-macro-server-validator';

const root = resolve(import.meta.dir, '..');

test('the Desktop validator is current and never compiles at run time', async () => {
  const generated = await generateMacroServerValidator(root);
  expect(await readFile(resolve(root, macroServerValidatorPath), 'utf8')).toBe(generated);
  expect(generated).not.toMatch(/\b(?:eval|Function)\s*\(/);
  expect(generated).not.toContain('node:');
});

test('Desktop and the contract give the same verdict on every example', async () => {
  const fixtures = resolve(root, 'contracts/macro-pilot/v2/macro-server/fixtures');
  const files = (await readdir(fixtures, { recursive: true })).filter(name => /(?:^|\/)(?:in)?valid\/.*\.json$/.test(name.replaceAll('\\', '/')));
  expect(files.length).toBeGreaterThan(50);
  let accepted = 0;
  for (const name of files) {
    const message = JSON.parse(await readFile(resolve(fixtures, name), 'utf8'));
    const verdict = desktopServerContract.validateMessage(message);
    expect(verdict, name).toEqual(macroServerContract.validateMessage(message));
    if (verdict.valid) accepted++;
  }
  expect(accepted).toBeGreaterThan(20);
}, 30_000);

test('a personal server can advertise every supported capability exactly once', async () => {
  const directory = resolve(root, 'contracts/macro-pilot/v2/macro-server');
  const schema = JSON.parse(await readFile(resolve(directory, 'schema.json'), 'utf8'));
  const response = JSON.parse(await readFile(resolve(directory, 'fixtures/valid/response-capabilities-personal.json'), 'utf8'));
  response.result.capabilities = [...schema.$defs.capability.enum];
  expect(desktopServerContract.validateMessage(response).valid).toBe(true);
  response.result.capabilities.push(response.result.capabilities[0]);
  expect(desktopServerContract.validateMessage(response).valid).toBe(false);
});
