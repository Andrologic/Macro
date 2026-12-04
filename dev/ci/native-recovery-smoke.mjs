#!/usr/bin/env bun

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const NATIVE_RECOVERY_TESTS = Object.freeze([
  'app_updates::tests::atomic_write_replaces_the_previous_file',
  'app_updates::tests::atomic_write_preserves_previous_file_on_native_replacement_failure',
  'db::tests::create_pool_applies_agent_run_migration_to_existing_baseline',
  'local_backup::tests::startup_recovers_interrupted_restore_and_preserves_rollback_archive',
  'local_backup::fault_tests::false_working_name_collision_rolls_back',
  'local_backup::fault_tests::profile_fault_assertions_detect_deliberate_mutations',
  'fs::operations::tests::test_read_directory_returns_error',
  'commands::skills::tests::script_runs_are_timed_out_and_truncated',
  'workspace::tests::create_project_rejects_missing_directory_without_creating_it',
  'workspace::tests::import_git_repo_rejects_missing_directory_without_creating_it',
]);

function rustHost() {
  const result = spawnSync('rustc', ['--version', '--verbose'], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error('rustc is unavailable');
  const host = result.stdout.match(/^host:\s*(\S+)/m)?.[1];
  if (!host) throw new Error('rustc did not report its host target');
  return host;
}

function createMissingSidecarPlaceholders(host) {
  const directory = 'src-tauri/binaries';
  mkdirSync(directory, { recursive: true });
  return ['macro-ai-runtime', 'macro-extension-runtime'].flatMap((name) => {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const path = `${directory}/${name}-${host}${suffix}`;
    if (existsSync(path)) return [];
    writeFileSync(path, 'native-test-placeholder');
    return [path];
  });
}

export function runNativeRecoverySmoke({ compactBuild = false } = {}) {
  const created = createMissingSidecarPlaceholders(rustHost());
  try {
    const build = spawnSync('cargo', [
      'test', '--manifest-path', 'src-tauri/Cargo.toml', '--locked', '--lib', '--no-run',
      '--message-format=json-render-diagnostics',
      // Keep the dependency profile compatible with the restored Rust cache.
      ...(compactBuild ? ['--config', 'profile.test.package.macro.debug=0'] : []),
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error(`Native recovery build failed with exit code ${build.status ?? 'unknown'}`);
    const executable = build.stdout.trim().split('\n').map(line => JSON.parse(line)).find(record =>
      record.reason === 'compiler-artifact' && record.target.name === 'macro_lib' &&
      record.profile.test && record.executable)?.executable;
    if (!executable) throw new Error('Cargo did not report the native recovery test executable');

    const list = spawnSync(executable, ['--list', '--format', 'terse'], { encoding: 'utf8', windowsHide: true });
    if (list.error) throw list.error;
    if (list.status !== 0) throw new Error(`Listing native recovery tests failed with exit code ${list.status ?? 'unknown'}`);
    const available = new Set(list.stdout.trim().split(/\r?\n/));
    for (const testName of NATIVE_RECOVERY_TESTS) {
      if (!available.has(`${testName}: test`)) throw new Error(`Native recovery test is missing: ${testName}`);
      console.log(`\n==> ${testName}`);
      const result = spawnSync(executable, ['--exact', testName], {
        cwd: 'src-tauri', stdio: 'inherit', windowsHide: true,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`${testName} failed with exit code ${result.status ?? 'unknown'}`);
    }
  } finally {
    created.forEach((path) => unlinkSync(path));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { runNativeRecoverySmoke({ compactBuild: process.argv.includes('--compact-build') }); } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
