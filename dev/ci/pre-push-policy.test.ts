import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
