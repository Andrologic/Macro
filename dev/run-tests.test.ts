import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IGNORED_PREFIXES,
  coverageDirectoryFor,
  filterFiles,
  isIgnoredPath,
  parseRunOptions,
  resolveConfiguredConcurrency,
  resolveConcurrency,
  runWithConcurrency,
  selectExactTestFiles,
  selectTestFiles,
  spawnArgsForFile,
  usesProductionConditions,
} from './run-tests.mjs';
import { formatDuration } from './format-duration.mjs';

describe('test file selection', () => {
  test('ignores worktrees, build output, and dependencies', () => {
    expect(IGNORED_PREFIXES).toContain('.worktrees/');
    expect(isIgnoredPath('.worktrees/refactor-local-test-pipeline/src/a.test.ts')).toBe(true);
    expect(isIgnoredPath('node_modules/x/y.test.ts')).toBe(true);
    expect(isIgnoredPath('src/a.test.ts')).toBe(false);
  });

  test('keeps only test files, normalized and sorted', () => {
    const selected = selectTestFiles([
      './src/b.test.tsx',
      'src\\a.test.ts',
      'src/component.tsx',
      '.worktrees/other/src/c.test.ts',
      'src/a.test.ts',
      'dist/generated.test.ts',
    ]);
    expect(selected).toEqual(['src/a.test.ts', 'src/b.test.tsx']);
  });

  test('excludes local temporary archives while keeping source directories named tmp', () => {
    expect(selectTestFiles([
      './tmp/review/src/agent.test.ts',
      'tmp\\assembly\\dev\\run-tests.test.ts',
      'src/tmp/cache.test.ts',
      'dev/run-tests.test.ts',
    ])).toEqual(['dev/run-tests.test.ts', 'src/tmp/cache.test.ts']);
  });

  test('the CLI executes the source file without running its archived copy', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'macro-test-selection-'));
    try {
      await mkdir(join(directory, 'src'), { recursive: true });
      await mkdir(join(directory, 'tmp/review/src'), { recursive: true });
      await writeFile(join(directory, 'src/probe.test.ts'),
        'import { test, expect } from "bun:test"; test("source", () => expect(true).toBe(true));\n');
      await writeFile(join(directory, 'tmp/review/src/probe.test.ts'),
        'import { test } from "bun:test"; test("archive", () => { throw new Error("ARCHIVE_EXECUTED"); });\n');
      const child = Bun.spawn([process.execPath, join(import.meta.dir, 'run-tests.mjs'), '--concurrency=1'], {
        cwd: directory,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
      expect(stdout).toContain('All 1 test file(s) passed');
      expect(stdout).not.toContain('ARCHIVE_EXECUTED');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('per-file spawn arguments', () => {
  test.each([
    'src/components/chat/composer/ComposerEditor.test.tsx',
    'src/components/chat/ChatZone.test.tsx',
  ])('keeps React in test mode but selects Lexical production exports for %s', (file) => {
    expect(usesProductionConditions(file.replaceAll('/', '\\'))).toBe(true);
    expect(spawnArgsForFile(file)).toEqual([
      '--conditions=production',
      'test',
      '--timeout=30000',
      `./${file}`,
    ]);
  });

  test('runs every other file with plain test conditions', () => {
    expect(spawnArgsForFile('src/stores/workspace.test.ts')).toEqual([
      'test',
      '--timeout=30000',
      './src/stores/workspace.test.ts',
    ]);
  });

  test('coverage opt-in writes an isolated lcov report directory per file', () => {
    const args = spawnArgsForFile('src/services/git/review.test.ts', { coverage: true });
    expect(args).toEqual([
      'test',
      '--timeout=30000',
      '--coverage',
      '--coverage-reporter=lcov',
      '--coverage-dir=coverage/tests/src_services_git_review-5d3694dd',
      './src/services/git/review.test.ts',
    ]);
    expect(coverageDirectoryFor('coverage/tests/', 'src/a/b.test.tsx')).toMatch(
      /^coverage\/tests\/src_a_b-[a-f0-9]{8}$/,
    );
    expect(coverageDirectoryFor('coverage/tests', 'src/a-b.test.ts')).not.toBe(
      coverageDirectoryFor('coverage/tests', 'src/a_b.test.ts'),
    );
  });
});

describe('run options', () => {
  test('parses flags and positional filters', () => {
    const options = parseRunOptions(['--concurrency=3', '--coverage', '--', 'stores']);
    expect(options.concurrency).toBe(3);
    expect(options.coverage).toBe(true);
    expect(options.filters).toEqual(['stores']);
    expect(options.only).toEqual([]);
  });

  test('lists exact paths like discovery with both separator styles and no duplicates', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'macro-test-list-'));
    try {
      await mkdir(join(directory, 'src'));
      await mkdir(join(directory, 'tmp'));
      for (const file of ['src/a.test.ts', 'src/b.test.tsx', 'tmp/archive.test.ts']) {
        await writeFile(join(directory, file), '');
      }
      const list = (...args: string[]) => {
        const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'run-tests.mjs'), '--list', ...args], {
          cwd: directory,
        });
        expect(result.exitCode).toBe(0);
        return result.stdout.toString().trim().split(/\r?\n/);
      };
      expect(list()).toEqual(['src/a.test.ts', 'src/b.test.tsx']);
      expect(list('SRC/B')).toEqual(['src/b.test.tsx']);
      expect(list('--only', '.\\src\\b.test.tsx', '--only=./src/a.test.ts', '--only=src/b.test.tsx')).toEqual(list());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('rejects excluded, hidden, non-test, missing and out-of-tree paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'macro-test-exact-'));
    const root = join(directory, 'repo');
    try {
      await mkdir(join(root, 'tmp'), { recursive: true });
      await mkdir(join(root, 'folder.test.ts'));
      await writeFile(join(directory, 'outside.test.ts'), '');
      for (const file of ['tmp/archive.test.ts', '.hidden.test.ts', 'source.ts', 'ok.test.ts']) {
        await writeFile(join(root, file), '');
      }
      for (const file of [
        'tmp\\archive.test.ts', '.hidden.test.ts', 'folder.test.ts', 'source.ts', 'missing.test.ts',
        '../outside.test.ts', join(root, 'ok.test.ts'), 'tmp/../ok.test.ts', 'OK.test.ts',
      ]) {
        expect(() => selectExactTestFiles(['ok.test.ts', file], root)).toThrow(/Exact test file not found/);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('never follows linked directories or files outside the repository', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'macro-test-links-'));
    const root = join(directory, 'repo');
    try {
      await mkdir(root);
      await mkdir(join(directory, 'other'));
      const outside = join(directory, 'other/probe.test.ts');
      await writeFile(outside, '');
      await symlink(join(directory, 'other'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => selectExactTestFiles(['linked/probe.test.ts'], root)).toThrow(/not found/i);
      if (process.platform !== 'win32') {
        await symlink(outside, join(root, 'linked.test.ts'));
        expect(() => selectExactTestFiles(['linked.test.ts'], root)).toThrow(/not found/i);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('rejects ambiguous filter combinations and missing option values', () => {
    expect(() => parseRunOptions(['--only', 'src/a.test.ts', 'stores'])).toThrow(/cannot be combined/i);
    expect(() => parseRunOptions(['--only'])).toThrow(/requires an exact/i);
  });

  test('rejects unknown options and invalid concurrency', () => {
    expect(() => parseRunOptions(['--watch'])).toThrow(/Unknown option/);
    expect(() => resolveConcurrency(Number('0'))).toThrow(/concurrency/i);
    expect(() => resolveConcurrency(1.5)).toThrow(/integer/i);
  });

  test('prefers the CLI concurrency and otherwise reads the environment', () => {
    expect(resolveConfiguredConcurrency(3, '5')).toBe(3);
    expect(resolveConfiguredConcurrency(undefined, '5')).toBe(5);
    expect(() => resolveConfiguredConcurrency(undefined, 'invalid')).toThrow(/concurrency/i);
  });

  test('filters are case-insensitive substrings', () => {
    expect(filterFiles(['src/stores/A.test.ts'], ['stores/a'])).toEqual(['src/stores/A.test.ts']);
    expect(filterFiles(['src/a.test.ts'], [])).toEqual(['src/a.test.ts']);
  });
});

describe('bounded concurrency runner', () => {
  test('never exceeds the limit and preserves input order', async () => {
    let active = 0;
    let peak = 0;
    const results = await runWithConcurrency([30, 10, 20, 40], 2, async (delay) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, delay));
      active -= 1;
      return delay * 2;
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual([60, 20, 40, 80]);
  });

  test('handles fewer items than slots', async () => {
    const results = await runWithConcurrency(['a'], 8, async (item) => item.toUpperCase());
    expect(results).toEqual(['A']);
  });

  test('rejects an invalid worker limit instead of silently skipping work', async () => {
    expect(runWithConcurrency(['a'], 0, async (item) => item)).rejects.toThrow(/worker limit/i);
  });

  test('stops scheduling new work after a worker throws', async () => {
    const started = [];
    await expect(runWithConcurrency([1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      if (item === 1) {
        throw new Error('spawn failed');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      return item;
    })).rejects.toThrow('spawn failed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual([1, 2]);
  });
});

describe('duration formatting', () => {
  test('renders seconds under a minute and minutes beyond', () => {
    expect(formatDuration(5000)).toBe('5.0s');
    expect(formatDuration(59000)).toBe('59.0s');
    expect(formatDuration(61000)).toBe('1m 1s');
    expect(formatDuration(125000)).toBe('2m 5s');
  });
});
