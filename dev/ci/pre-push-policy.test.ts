import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePrePushInput, strongestProfile, targetBaseForBranch } from './pre-push-policy.mjs';

describe('pre-push policy', () => {
  test('uses main as the base for topic branches', () => {
    expect(targetBaseForBranch('feature/hooks', '')).toEqual({ ref: 'origin/main', mode: 'merge-base' });
    expect(targetBaseForBranch('release/0.1.0', '')).toEqual({ ref: 'origin/main', mode: 'merge-base' });
    expect(targetBaseForBranch('hotfix/security', '')).toEqual({ ref: 'origin/main', mode: 'merge-base' });
  });

  test('uses the exact previous commit for pushes to main', () => {
    expect(targetBaseForBranch('main', 'abc123')).toEqual({ ref: 'abc123', mode: 'direct' });
    expect(targetBaseForBranch('main', '0'.repeat(40))).toEqual({ ref: 'origin/main', mode: 'direct' });
  });

  test('selects the strongest profile across pushed refs', () => {
    expect(strongestProfile(['documentation', 'frontend'])).toBe('frontend');
    expect(strongestProfile(['frontend', 'full'])).toBe('full');
  });

  test('parses the Git pre-push protocol', () => {
    expect(parsePrePushInput('refs/heads/feature/a abc refs/heads/feature/a 000\n')).toEqual([{
      localRef: 'refs/heads/feature/a',
      localSha: 'abc',
      remoteRef: 'refs/heads/feature/a',
      remoteSha: '000',
    }]);
  });

  test('checks every release destination before running any tag preflight', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'macro-release-hook-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      git('init', '-b', 'main');
      mkdirSync(join(cwd, 'dev/release'), { recursive: true });
      writeFileSync(join(cwd, 'dev/release/preflight.mjs'), "console.log('stub', ...process.argv.slice(2));\n");
      git('add', 'dev/release/preflight.mjs');
      git('-c', 'user.name=Macro Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Stub preflight');
      const head = git('rev-parse', 'HEAD');
      const hook = (input: string) => spawnSync(process.execPath, [fileURLToPath(new URL('./pre-push.mjs', import.meta.url))],
        { cwd, encoding: 'utf8', input });
      const zero = '0'.repeat(40);
      const valid = `refs/tags/v1.0.0 ${head} refs/tags/v1.0.0 ${zero}\n`;
      for (const source of ['refs/heads/main', 'HEAD', 'refs/tags/v1.0.0']) {
        const result = hook(valid + `${source} ${head} refs/tags/v2.0.0 ${zero}\n`);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Release destination refs/tags/v2.0.0');
        expect(result.stdout).not.toContain('stub');
      }
      const result = hook(valid + `refs/tags/v1.0.0 ${head} refs/tags/archive ${zero}\n`);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('stub --tag v1.0.0');
    } finally { rmSync(cwd, { force: true, recursive: true }); }
  });

  test('validates explicit HEAD pushes by destination and refuses to check a different revision', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'macro-pre-push-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    try {
      git('init', '-b', 'main');
      git('config', 'user.name', 'Macro Test');
      git('config', 'user.email', 'test@example.invalid');
      git('commit', '--allow-empty', '-m', 'Initial revision');
      const base = git('rev-parse', 'HEAD');
      git('update-ref', 'refs/remotes/origin/main', base);
      git('checkout', '-b', 'topic');
      writeFileSync(join(cwd, 'README.md'), 'Updated documentation\n');
      git('add', 'README.md');
      git('commit', '-m', 'Update documentation');
      const head = git('rev-parse', 'HEAD');
      const hook = (input: string) => spawnSync(process.execPath, [fileURLToPath(new URL('./pre-push.mjs', import.meta.url)), '--dry-run'],
        { cwd, encoding: 'utf8', input });

      const topic = hook(`HEAD ${head} refs/heads/destination ${'0'.repeat(40)}\n`);
      expect(topic.status).toBe(0);
      expect(topic.stdout).toContain(`- destination: ${base.slice(0, 12)}..${head.slice(0, 12)} (merge-base)`);
      const main = hook(`refs/heads/topic ${head} refs/heads/main ${base}\n`);
      expect(main.stdout).toContain(`- main: ${base.slice(0, 12)}..${head.slice(0, 12)} (direct)`);

      git('checkout', 'main');
      const different = hook(`refs/heads/topic ${head} refs/heads/destination ${'0'.repeat(40)}\n`);
      expect(different.status).toBe(1);
      expect(different.stderr).toContain(`uses ${head.slice(0, 12)}, but this worktree is at ${base.slice(0, 12)}`);
    } finally { rmSync(cwd, { force: true, recursive: true }); }
  });
});
