import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('bundle budgets require real, nonempty chunks including an application entry', () => {
  const assets = mkdtempSync(join(tmpdir(), 'macro-bundle-budget-'));
  const check = () => spawnSync(process.execPath, [join(import.meta.dir, 'check-bundle-size.mjs'), assets],
    { encoding: 'utf8' });
  try {
    expect(check().status).not.toBe(0);
    writeFileSync(join(assets, 'vendor-hash.js'), 'export {}');
    expect(check().stderr).toContain('Missing built entry chunk');
    const entry = join(assets, 'main-hash.js');
    writeFileSync(entry, '');
    expect(check().status).not.toBe(0);
    writeFileSync(entry, 'export {}');
    expect(check().status).toBe(0);
    writeFileSync(entry, 'x'.repeat(1_200_001));
    expect(check().stderr).toContain('entry: main-hash.js');
    rmSync(entry);
    mkdirSync(entry);
    expect(check().status).not.toBe(0);
  } finally {
    rmSync(assets, { recursive: true, force: true });
  }
});
