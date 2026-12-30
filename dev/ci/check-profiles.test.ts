import { describe, expect, test } from 'bun:test';
import { profileForClassification, stepsForProfile } from './check-profiles.mjs';

const names = (profile: string, platform = 'linux') =>
  stepsForProfile(profile, { platform }).map((entry) => entry.name);

describe('local CI profiles', () => {
  test('documentation checks stay lightweight', () => {
    expect(names('documentation')).toEqual([
      'Check version manifests',
      'Reject generated binaries',
      'Check Tauri updater configuration',
    ]);
  });

  test('native checks include frontend and Rust validation', () => {
    const checks = names('native');
    expect(checks).toContain('Run frontend tests');
    expect(checks).toContain('Run locked Rust tests for all targets');
    expect(checks).toContain('Run locked Rust doc tests');
    expect(checks).not.toContain('Check all Windows native targets');
  });

  test('parallel Linux profiles preserve every check in conservative validation', () => {
    expect(new Set([...names('frontend'), ...names('argentic'), ...names('native-macro')]))
      .toEqual(new Set(names('native')));
  });

  test('parallel Linux native jobs preserve every focused check', () => {
    const argentic = names('argentic-ci').filter(name => ![
      'Run standalone Argentic content reader harness',
      'Run standalone Argentic cases outside the parallel suite',
    ].includes(name));
    expect(new Set([...argentic, ...names('native-contracts'), ...names('native-tests')]))
      .toEqual(new Set(names('native-core').filter(name => name !== 'Verify native process interruption recovery')));
  });

  test('runs isolated Argentic cases once on Linux and on the ARM64 macOS runner', () => {
    const checks = stepsForProfile('argentic-ci');
    const runtime = checks.find(check => check.args.includes('argentic-runtime') && check.args.includes('nextest'));
    const cases = [
      'standalone::tests::argentic_tests::plan_first_auto_blocks_writes_until_a_plan',
      'engine::host::conformance::call_executor_tests::private_mcp::private_mcp_does_not_send_without_current_consent',
      'engine::host::runtime_tests::codex_continuity::official_review_project_runs_with_a_scripted_reviewer_without_granting_issues',
    ];
    const isolated = (partition?: string) => stepsForProfile('argentic-ci', { partition })
      .filter(check => check.args.includes('argentic-runtime') && check.args.includes('--exact'))
      .map(check => check.args);
    const command = [
      'dev/ci/argentic.mjs', 'argentic-runtime', 'test', '--locked', '--lib',
      '--', ...cases, '--exact', '--test-threads=1',
    ];
    expect(isolated()).toEqual([command]);
    expect(isolated('slice:1/2')).toEqual([]);
    expect(isolated('slice:2/2')).toEqual([command]);
    expect(runtime?.args.slice(-2)).toEqual([
      '-E', `not (binary(=content_reader) | test(=${cases[0]}) | test(=${cases[1]}) | test(=${cases[2]}))`,
    ]);
  });

  test('runs the custom Argentic content reader through Cargo exactly once', () => {
    const checks = stepsForProfile('argentic-ci');
    expect(checks.filter(check => check.args.includes('content_reader')).map(check => check.args)).toEqual([
      ['dev/ci/argentic.mjs', 'argentic-runtime', 'test', '--locked', '--test', 'content_reader'],
    ]);
  });

  test('keeps host_restart and other integration binaries on ARM64 regardless of test order', () => {
    const filter = (partition?: string) => {
      const runtime = stepsForProfile('argentic-ci', { partition })
        .find(check => check.args.includes('argentic-runtime') && check.args.includes('nextest'))!;
      expect(runtime.args).toContain('--no-tests=fail');
      expect(runtime.args).not.toContain('--partition');
      expect(runtime.args.at(-2)).toBe('-E');
      return runtime.args.at(-1)!;
    };
    const shared = filter();
    const intel = filter('slice:1/2');
    expect(intel.startsWith(`${shared} & (kind(lib) & test(/`)).toBe(true);
    const libraryGroup = intel.slice(`${shared} & `.length);
    expect(filter('slice:2/2')).toBe(`${shared} & not ${libraryGroup}`);
  });

  test('splits the macOS runtime tests without duplicating or dropping the other Argentic checks', () => {
    const partitions = ['slice:1/2', 'slice:2/2'];
    const shared = stepsForProfile('argentic-ci');
    const runtime = shared.find(check => check.args.includes('argentic-runtime') && check.args.includes('nextest'))!;
    const dispatched = partitions.flatMap(partition => {
      const [first, ...other] = stepsForProfile('argentic-ci', { partition });
      expect(first.args.slice(0, -1)).toEqual(runtime.args.slice(0, -1));
      return other;
    });
    expect(dispatched.map(check => check.name).sort())
      .toEqual(shared.filter(check => check !== runtime).map(check => check.name).sort());
    expect(() => stepsForProfile('argentic-ci', { partition: 'slice:3/3' })).toThrow();
  });

  test('parallel Windows jobs preserve every check of the conservative profile', () => {
    expect(new Set([...names('windows-contracts', 'win32'), ...names('windows-targets', 'win32')]))
      .toEqual(new Set(names('windows', 'win32')));
  });

  test('runs every native target in the requested partition', () => {
    for (const shard of [1, 2, 3, 4]) {
      const partition = `hash:${shard}/4`;
      const checks = stepsForProfile('native-tests', { partition, platform: 'linux' });
      expect(checks.find((check) => check.args.includes('--all-targets'))?.args).toEqual([
        'dev/ci/argentic.mjs', 'macro', 'nextest', '--locked', '--features', 'performance-sqlite',
        '--all-targets', '--no-tests=fail', '--partition', partition,
      ]);
    }
  });

  test('native core builds the required sidecar before Rust tests on a clean checkout', () => {
    expect(names('native-core')).toEqual([
      'Install locked frontend dependencies',
      'Check version manifests',
      'Reject generated binaries',
      'Check Tauri updater configuration',
      'Check domain import boundaries',
      'Typecheck Copilot bridge',
      'Build AI runtime sidecar',
      'Check generated config contracts',
      'Check generated ipc contracts',
      'Run locked argentic-core tests for all targets',
      'Run locked argentic-core doc tests',
      'Run locked argentic-runtime tests for all targets',
      'Run locked argentic-runtime doc tests',
      'Run locked argentic-harness tests for all targets',
      'Run locked argentic-harness doc tests',
      'Build standalone Argentic host',
      'Verify native approval boundary',
      'Run locked Rust tests for all targets',
      'Run locked Rust doc tests',
      'Test Macro Engine and Server without Desktop',
      'Compare the Linux server binary with the Desktop reference',
      'Verify headless HTTP transport',
      'Verify native process interruption recovery',
    ]);
  });

  test('sidecar checks install dependencies unless the caller already did', () => {
    expect(names('sidecar')).toEqual([
      'Install locked frontend dependencies',
      'Typecheck Copilot bridge',
      'Build AI runtime sidecar',
    ]);
    expect(stepsForProfile('sidecar', { skipInstall: true }).map((entry) => entry.name)).toEqual([
      'Typecheck Copilot bridge',
      'Build AI runtime sidecar',
    ]);
  });

  test('full profiles test every native target once on every platform', () => {
    for (const platform of ['linux', 'win32']) {
      const steps = stepsForProfile('full', { platform });
      const rustTests = steps.find((entry) => entry.name === 'Run locked Rust tests for all targets');
      expect(rustTests?.args).toContain('--all-targets');
      expect(steps.filter((entry) => entry.name === 'Run locked Rust doc tests')).toHaveLength(1);
      expect(steps.filter((entry) => entry.name === 'Check all Windows native targets')).toHaveLength(0);
    }
  });

  test('the focused Windows profile checks every target without running the full suite', () => {
    expect(names('windows', 'win32')).toContain('Check all Windows native targets');
    expect(names('windows', 'win32')).not.toContain('Run locked Rust tests for all targets');
  });

  test('Windows core prepares the required sidecar before checking Rust targets', () => {
    const checks = names('windows-core', 'win32');
    expect(checks).toContain('Check all Windows native targets');
    expect(checks.indexOf('Install locked frontend dependencies')).toBe(0);
    expect(checks.indexOf('Build AI runtime sidecar')).toBeGreaterThan(0);
    expect(checks.indexOf('Build AI runtime sidecar')).toBeLessThan(checks.indexOf('Check all Windows native targets'));
    expect(checks).not.toContain('Run frontend tests');
  });

  test('frontend checks typecheck once and build without a second tsc pass', () => {
    const steps = stepsForProfile('frontend');
    expect(steps.filter((entry) => entry.name === 'Typecheck frontend')).toHaveLength(1);
    expect(steps.find((entry) => entry.name === 'Build frontend')?.args).toEqual(['run', 'build:vite']);
  });

  test('classification selects the smallest safe profile', () => {
    expect(profileForClassification({ documentation_only: true })).toBe('documentation');
    expect(profileForClassification({ frontend: true })).toBe('frontend');
    expect(profileForClassification({ native: true })).toBe('full');
    expect(profileForClassification({ configuration: true })).toBe('full');
    expect(profileForClassification({})).toBe('full');
  });

  test('checks extracted boundaries once before native compilation in every native profile', () => {
    for (const profile of ['native', 'native-core', 'windows', 'windows-core', 'full']) {
      const steps = stepsForProfile(profile, { skipInstall: true });
      const guards = steps.filter((entry) => entry.args.includes('architecture:check'));
      expect(guards).toHaveLength(1);
      expect(steps.indexOf(guards[0])).toBeLessThan(steps.findIndex((entry) => entry.command === 'cargo'));
    }
  });

  test('typechecks Copilot once in code profiles and before building a sidecar', () => {
    for (const profile of ['frontend', 'native', 'native-core', 'sidecar', 'windows', 'windows-core', 'full']) {
      for (const skipInstall of [false, true]) {
        const steps = stepsForProfile(profile, { skipInstall });
        const checks = steps.filter((entry) => entry.args.includes('typecheck:copilot'));
        expect(checks).toHaveLength(1);
        expect(checks[0]).toMatchObject({ command: 'bun', args: ['run', 'typecheck:copilot'] });
        const sidecarIndex = steps.findIndex((entry) => entry.args.includes('build:ai-runtime'));
        if (sidecarIndex !== -1) expect(steps.indexOf(checks[0])).toBeLessThan(sidecarIndex);
      }
    }
    expect(stepsForProfile('documentation').some((entry) => entry.args.includes('typecheck:copilot'))).toBe(false);
  });
});


test('active native profiles check both generated contract domains after the sidecar', () => {
  for (const profile of ['native', 'native-core', 'windows', 'windows-core', 'full']) {
    const steps = stepsForProfile(profile);
    for (const domain of ['config', 'ipc']) {
      const checks = steps.filter((entry) => entry.args.includes('generate_config') && entry.args.includes(domain));
      expect(checks).toHaveLength(1);
      expect(checks[0].args).toContain('--check');
      expect(checks[0].args).toContain('--locked');
      expect(steps.indexOf(checks[0])).toBeGreaterThan(steps.findIndex((entry) => entry.name === 'Build AI runtime sidecar'));
    }
  }
  expect(stepsForProfile('frontend').some((entry) => entry.args.includes('generate_config'))).toBe(false);
});

test('process recovery is explicit in Linux native profiles and absent from frontend checks', () => {
  for (const profile of ['native', 'native-core', 'native-macro', 'full']) {
    const steps = stepsForProfile(profile, { platform: 'linux' });
    const recovery = steps.filter(entry => entry.args.includes('test:native:process-recovery'));
    expect(recovery).toHaveLength(1);
    expect(recovery[0].args).toContain('--reuse-native-build');
    expect(steps.indexOf(recovery[0])).toBeGreaterThan(steps.findIndex(entry =>
      entry.name === 'Run locked Rust tests for all targets'));
  }
  for (const platform of ['darwin', 'win32']) {
    for (const profile of ['native', 'native-core', 'full']) {
      expect(stepsForProfile(profile, { platform }).some(entry => entry.args.includes('test:native:process-recovery'))).toBe(false);
    }
  }
  for (const profile of ['frontend', 'documentation', 'windows', 'windows-core', 'sidecar']) {
    expect(stepsForProfile(profile).some(entry => entry.args.includes('test:native:process-recovery'))).toBe(false);
  }
});


test('native profiles reuse the headless HTTP smoke once after native compilation', () => {
  for (const platform of ['linux', 'win32', 'darwin']) {
    for (const profile of ['native', 'native-core', 'windows', 'windows-core', 'full']) {
      const steps = stepsForProfile(profile, { platform });
      const checks = steps.filter(entry => entry.args.includes('test:e2e:headless'));
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ command: 'bun', args: ['run', 'test:e2e:headless', '--reuse-native-build'] });
      expect(steps.indexOf(checks[0])).toBeGreaterThan(steps.findLastIndex(entry => entry.command === 'cargo'));
    }
  }
  for (const profile of ['frontend', 'documentation', 'sidecar']) {
    expect(stepsForProfile(profile).some(entry => entry.args.includes('test:e2e:headless'))).toBe(false);
  }
});


test('exhaustive native profiles test all standalone workspaces and build the real host', () => {
  for (const profile of ['argentic', 'native', 'native-core', 'full']) {
    const steps = stepsForProfile(profile);
    for (const crate of ['argentic-core', 'argentic-runtime', 'argentic-harness']) {
      const own = steps.filter(entry => entry.args.includes(crate));
      expect(own.filter(entry => entry.args.includes('--all-targets') && entry.args[0] === 'dev/ci/argentic.mjs')).toHaveLength(1);
      expect(own.filter(entry => entry.args.includes('--doc'))).toHaveLength(1);
      expect(own.every(entry => entry.args.includes('--locked'))).toBe(true);
    }
    const hostBuild = steps.filter(entry => entry.args.includes('argentic-host'));
    expect(hostBuild).toHaveLength(1);
    expect(hostBuild[0].args.slice(-2)).toEqual(['--bin', 'argentic-host']);
    expect(steps.filter(entry => entry.args.includes('approval_boundary'))).toHaveLength(1);
  }
  expect(stepsForProfile('argentic').every(entry => entry.args[0] === 'dev/ci/argentic.mjs')).toBe(true);
  for (const profile of ['windows', 'windows-core']) {
    for (const crate of ['argentic-core', 'argentic-runtime', 'argentic-harness']) {
      expect(stepsForProfile(profile).filter(entry => entry.args[0] === 'dev/ci/argentic.mjs'
        && entry.args[2] === 'check' && entry.args.includes(crate)
        && entry.args.includes('--all-targets'))).toHaveLength(1);
    }
  }
});
