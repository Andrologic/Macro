import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const workflowsWithFrontendCaches = [
  '.github/workflows/ci.yml',
  '.github/workflows/preview.yml',
  '.github/workflows/release.yml',
].map((path) => parse(readFileSync(path, 'utf8')));
type WorkflowStep = { name?: string; with?: { path?: string; key?: string } };
type WorkflowJob = { steps?: WorkflowStep[] };
const stepByName = (jobName: string, stepName: string) => (
  workflow.jobs[jobName].steps.find((step: { name?: string }) => step.name === stepName)
);

describe('GitHub CI routing', () => {
  test('publishes the Linux routing flags with a conservative fallback', () => {
    for (const flag of ['linux', 'native', 'configuration']) {
      expect(workflow.jobs.classify.outputs[flag]).toBe('${{ steps.changes.outputs.' + flag + ' }}');
      expect(stepByName('classify', 'Classify changed paths').run).toContain(`echo "${flag}=true"`);
    }
  });

  test('routes native changes to bounded macOS recovery tests', () => {
    expect(workflow.jobs.classify.outputs.macos).toBe('${{ steps.changes.outputs.macos }}');
    expect(stepByName('classify', 'Classify changed paths').run).toContain('echo "macos=true"');
    expect(stepByName('macos', 'Run macOS migration, recovery, and updater smoke tests').run)
      .toBe('bun dev/ci/native-recovery-smoke.mjs');
    expect(stepByName('windows', 'Run Windows migration, recovery, and updater smoke tests').run)
      .toBe('bun dev/ci/native-recovery-smoke.mjs');
  });

  test('installs frontend dependencies for frontend checks and native sidecar builds', () => {
    const frontendJob = 'linux-frontend-argentic';
    const frontend = stepByName(frontendJob, 'Run shared frontend validation profile');
    expect(frontend.if).toBe("needs.classify.outputs.frontend == 'true' || needs.classify.outputs.configuration == 'true'");
    expect(stepByName(frontendJob, 'Install locked frontend dependencies').if).toBe(frontend.if);
    for (const job of ['linux-native', 'windows']) {
      const install = stepByName(job, 'Install locked frontend dependencies');
      expect(install.run).toBe('bun install --frozen-lockfile');
      expect(install.if).toBeUndefined();
    }
  });

  test('runs Macro and standalone Argentic in parallel for native changes', () => {
    const nativeCondition = "needs.classify.outputs.native == 'true' || needs.classify.outputs.configuration == 'true'";
    expect(workflow.jobs['linux-native'].if).toContain(nativeCondition);
    for (const name of ['Run focused native validation profile', 'Run conservative validation profile']) {
      expect(stepByName('linux-native', name).run).toContain('--profile native-macro --skip-install');
    }
    expect(workflow.jobs['linux-frontend-argentic'].if).toContain("outputs.linux == 'true'");
    expect(stepByName('linux-frontend-argentic', 'Run shared frontend validation profile').run)
      .toContain('--profile frontend --skip-install');
    const argentic = stepByName('linux-frontend-argentic', 'Test standalone Argentic engine and host');
    expect(argentic.if).toBe(nativeCondition);
    expect(argentic.run).toContain('--profile argentic');
  });

  test('keeps both Linux jobs behind the required validation check', () => {
    expect(workflow.jobs.linux.name).toBe('Linux validation');
    expect(workflow.jobs.linux.needs).toEqual(['classify', 'linux-native', 'linux-frontend-argentic']);
    expect(workflow.jobs.linux.if).toContain('always()');
    const check = stepByName('linux', 'Check Linux job results');
    expect(check.env.NATIVE_RESULT).toBe('${{ needs.linux-native.result }}');
    expect(check.env.FRONTEND_ARGENTIC_RESULT).toBe('${{ needs.linux-frontend-argentic.result }}');
    expect(check.env.EXPECTED_NATIVE_RESULT).toContain("&& 'success' || 'skipped'");
  });

  test('uses the native profiles for the Windows sidecar build', () => {
    expect(stepByName('windows', 'Run focused Windows native profile').run)
      .toContain('--profile windows-core --skip-install');
    expect(stepByName('windows', 'Run conservative Windows validation profile').run)
      .toContain('--profile windows --skip-install');
  });

  test('keys every dependency cache by platform, architecture, Bun, and install configuration', () => {
    const caches = workflowsWithFrontendCaches.flatMap((document) => (
      Object.values(document.jobs as Record<string, WorkflowJob>)
        .flatMap((job) => job.steps || [])
        .filter((step) => step.name === 'Restore frontend dependency cache')
    ));
    expect(caches).toHaveLength(7);

    for (const cache of caches) {
      expect(cache.with?.path).toBe('node_modules');
      expect(cache.with?.key).toContain('${{ runner.os }}');
      expect(cache.with?.key).toContain('${{ runner.arch }}');
      expect(cache.with?.key).toContain('bun-1.3.14');
      expect(cache.with?.key).toContain("hashFiles('package.json', 'bun.lock', 'bunfig.toml')");
    }
  });
});


test('macOS exercises standalone native host paths independently of Tauri', () => {
  expect(stepByName('macos', 'Test standalone Argentic engine and host').run)
    .toBe('bun dev/ci/run-checks.mjs --profile argentic');
});
