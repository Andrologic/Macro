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
    const recovery = stepByName('argentic-macos', 'Run macOS migration, recovery, and updater smoke tests');
    expect(recovery.if).toBe('${{ !cancelled() && matrix.recovery == true }}');
    expect(recovery['timeout-minutes']).toBe(30);
    expect(recovery.run).toBe('bun dev/ci/native-recovery-smoke.mjs --compact-build');
    expect(stepByName('windows-native', 'Run Windows migration, recovery, and updater smoke tests').run)
      .toBe('bun dev/ci/native-recovery-smoke.mjs');
  });

  test('installs frontend dependencies in the jobs that build the sidecar or frontend', () => {
    for (const job of ['linux-native', 'linux-frontend', 'windows-native']) {
      expect(stepByName(job, 'Install locked frontend dependencies').run).toBe('bun install --frozen-lockfile');
    }
    expect(stepByName('windows-native', 'Install locked frontend dependencies').if).toBe("matrix.profile != 'recovery'");
  });

  test('runs four native test partitions and the contract checks in parallel', () => {
    const native = workflow.jobs['linux-native'];
    expect(native.if).toContain("needs.classify.outputs.native == 'true' || needs.classify.outputs.configuration == 'true'");
    expect(native.strategy.matrix.shard).toEqual([0, 1, 2, 3, 4]);
    expect(native.env.CARGO_TERM_COLOR).toBe('never');
    expect(stepByName('linux-native', 'Run native test shard').run)
      .toContain('--partition "hash:$SHARD/4"');
    const processRecovery = stepByName('linux-native', 'Verify native process interruption recovery');
    expect(processRecovery.if).toBe('matrix.shard == 1');
    expect(processRecovery.run).toBe('bun run test:native:process-recovery --reuse-native-build');
    for (const name of ['Run focused native validation profile', 'Run conservative validation profile']) {
      const step = stepByName('linux-native', name);
      expect(step.if).toContain('matrix.shard == 0');
      expect(step.run).toContain('--profile native-contracts --skip-install');
    }
  });

  test('checks every required Linux dependency even after a failure or skip', () => {
    expect(workflow.jobs.linux.name).toBe('Linux validation');
    expect(workflow.jobs.linux.needs).toEqual(['classify', 'linux-native', 'linux-frontend', 'argentic']);
    expect(workflow.jobs.linux.if).toContain('always()');
    const check = stepByName('linux', 'Check Linux job results');
    expect(check.env.NATIVE_RESULT).toBe('${{ needs.linux-native.result }}');
    expect(check.env.FRONTEND_RESULT).toBe('${{ needs.linux-frontend.result }}');
    expect(check.env.ARGENTIC_RESULT).toBe('${{ needs.argentic.result }}');
  });

  test('requires the Windows contracts, compile checks and recovery matrix', () => {
    expect(workflow.jobs['windows-native'].strategy.matrix.profile).toEqual(['contracts', 'targets', 'recovery']);
    expect(workflow.jobs.windows.name).toBe('Windows native check');
    expect(workflow.jobs.windows.needs).toContain('windows-native');
    expect(workflow.jobs.windows.if).toContain('always()');
    expect(stepByName('windows', 'Check Windows job results').env.WINDOWS_RESULT)
      .toBe('${{ needs.windows-native.result }}');
  });

  test('keys every dependency cache by platform, architecture, Bun, and install configuration', () => {
    const caches = workflowsWithFrontendCaches.flatMap((document) => (
      Object.values(document.jobs as Record<string, WorkflowJob>)
        .flatMap((job) => job.steps || [])
        .filter((step) => step.name === 'Restore frontend dependency cache')
    ));
    expect(caches).toHaveLength(5);

    for (const cache of caches) {
      expect(cache.with?.path).toBe('node_modules');
      expect(cache.with?.key).toContain('${{ runner.os }}');
      expect(cache.with?.key).toContain('${{ runner.arch }}');
      expect(cache.with?.key).toContain('bun-1.3.14');
      expect(cache.with?.key).toContain("hashFiles('package.json', 'bun.lock', 'bunfig.toml')");
    }
  });
});


test('both macOS partitions require the ARM64 reader and only the second runs recovery', () => {
  expect(workflow.jobs.argentic.strategy.matrix.include).toEqual([
    { os: 'ubuntu-24.04', partition: '', recovery: false },
  ]);
  expect(workflow.jobs.argentic.env.ARGENTIC_REQUIRE_BWRAP).toBe('1');
  const sandbox = stepByName('argentic', 'Verify Bubblewrap can start Linux sandbox processes');
  expect(sandbox.if).toBe("runner.os == 'Linux'");
  expect(sandbox.run).toContain('bwrap --unshare-user');
  expect(sandbox.run).toContain('bwrap-userns-restrict');
  expect(sandbox.run).not.toContain('sysctl');
  const mac = workflow.jobs['argentic-macos'];
  expect(workflow.jobs.macos).toBeUndefined();
  expect(mac.if).toContain("needs.classify.outputs.macos == 'true'");
  expect(mac.strategy['fail-fast']).toBe(false);
  expect(mac['runs-on']).toBe('${{ matrix.os }}');
  expect(mac.env.ARGENTIC_REQUIRE_NATIVE_READER).toBe('1');
  expect(mac.steps).toEqual(workflow.jobs.argentic.steps);
  expect(mac.strategy.matrix.include).toEqual([
    { os: 'macos-15', partition: 'slice:1/2', recovery: false },
    { os: 'macos-15', partition: 'slice:2/2', recovery: true },
  ]);
  const check = stepByName('argentic', 'Test standalone Argentic engine and host');
  expect(check.env.PARTITION).toBe('${{ matrix.partition }}');
  expect(check.run).toContain('args+=(--partition "$PARTITION")');
});

test('the required macOS check covers both recovery and the Argentic matrix', () => {
  const gate = workflow.jobs['macos-validation'];
  expect(gate.name).toBe('macOS native recovery smoke');
  expect(gate.needs).toEqual(['classify', 'argentic-macos']);
  expect(gate.if).toContain('always()');
  const check = stepByName('macos-validation', 'Check macOS job results');
  expect(check.env.MACOS_RESULT).toBe('${{ needs.argentic-macos.result }}');
  expect(check.run).toContain('[[ "$MACOS_RESULT" == success ]]');
});
