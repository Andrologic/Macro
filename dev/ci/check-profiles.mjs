const step = (name, command, args) => ({ name, command, args });

const repositoryChecks = [
  step('Check version manifests', 'bun', ['dev/version/check.mjs']),
  step('Reject generated binaries', 'bun', ['dev/check-git-binaries.mjs']),
  step('Check Tauri updater configuration', 'bun', ['dev/release/updater-preflight.mjs']),
];

const installStep = step('Install locked frontend dependencies', 'bun', ['install', '--frozen-lockfile']);
const workflowStep = step('Validate GitHub workflows', 'bun', ['dev/ci/validate-workflows.mjs']);
const architectureCheck = step('Check domain import boundaries', 'bun', ['run', 'architecture:check']);
const copilotTypecheck = step('Typecheck Copilot bridge', 'bun', ['run', 'typecheck:copilot']);

const frontendChecks = [
  step('Validate Macro Server Connect contract', 'bun', ['contracts/macro-pilot/v2/macro-server/test.mjs']),
  architectureCheck,
  step('Check embedded Connect identities', 'bun', ['dev/generate-connect-transfer-identities.mjs', '--check']),
  step('Typecheck frontend', 'bun', ['run', 'typecheck']),
  copilotTypecheck,
  step('Lint frontend', 'bun', ['run', 'lint']),
  step('Audit translations', 'bun', ['run', 'i18n:audit']),
  step('Run frontend tests', 'bun', ['run', 'test']),
  step('Build frontend', 'bun', ['run', 'build:vite']),
  step('Check bundle budgets', 'bun', ['run', 'bundle:check']),
];

const sidecarCheck = step('Build AI runtime sidecar', 'bun', ['run', 'build:ai-runtime']);
const argenticScript = 'dev/ci/argentic.mjs';
const rustTestCheck = step('Run locked Rust tests for all targets', 'bun', [
  argenticScript, 'macro', 'test',
  '--locked',
  '--features', 'performance-sqlite',
  '--all-targets',
  '--',
  '--test-threads=1',
]);
function withNextest(check, runnerArgs = []) {
  const [script, target, , ...args] = check.args;
  return step(check.name, check.command, [
    script, target, 'nextest', ...args.slice(0, args.indexOf('--')), '--no-tests=fail',
    ...runnerArgs,
  ]);
}
// Test the standalone graph without unifying features with Desktop.
const serverTestCheck = step('Test Macro Engine and Server without Desktop', 'cargo', [
  'test', '--manifest-path', 'src-tauri/Cargo.toml', '--locked',
  '-p', 'macro-engine', '-p', 'macro-server',
]);
const serverReferenceCheck = step('Compare the Linux server binary with the Desktop reference', 'cargo', [
  'test', '--manifest-path', 'src-tauri/Cargo.toml', '--locked',
  '-p', 'macro-server', '--features', 'reference', '--lib', '--test', 'reference',
]);
const rustDocTestCheck = step('Run locked Rust doc tests', 'cargo', [
  'test',
  '--manifest-path',
  'src-tauri/Cargo.toml',
  '--locked',
  '--doc',
]);
const generatedContractChecks = ['config', 'ipc'].map((domain) => step(
  `Check generated ${domain} contracts`, 'cargo', [
    'run', '--manifest-path', 'src-tauri/Cargo.toml', '--locked', '--jobs', '2',
    '--example', 'generate_config', '--', '--domain', domain, '--check',
  ],
));
// Check the same standalone workspaces that Cargo resolves for Macro.
const argenticCrates = ['argentic-core', 'argentic-runtime', 'argentic-harness'];
const argenticChecks = argenticCrates.flatMap((crate) => [
  step(`Run locked ${crate} tests for all targets`, 'bun', [
    argenticScript, crate, 'test', '--locked', '--all-targets', '--', '--test-threads=1',
  ]),
  step(`Run locked ${crate} doc tests`, 'bun', [
    argenticScript, crate, 'test', '--locked', '--doc',
  ]),
]);
argenticChecks.push(
  step('Build standalone Argentic host', 'bun', [
    argenticScript, 'argentic-runtime', 'build', '--locked', '--bin', 'argentic-host',
  ]),
  step('Verify native approval boundary', 'bun', [
    argenticScript, 'argentic-runtime', 'test', '--locked', '--features', 'dev-support',
    '--test', 'approval_boundary', '--', '--test-threads=1',
  ]),
);
// Under concurrent load the provider deadline can expire and the restart
// scenario can close the consent receiver before the fixture sends its reply.
const isolatedArgenticTests = [
  'standalone::tests::argentic_tests::plan_first_auto_blocks_writes_until_a_plan',
  'engine::host::conformance::call_executor_tests::private_mcp::private_mcp_does_not_send_without_current_consent',
  // The reviewer reads instructions.md. On macOS only ARM64 qualifies the native reader.
  'engine::host::runtime_tests::codex_continuity::official_review_project_runs_with_a_scripted_reviewer_without_granting_issues',
];
// Keep the job labels stable. The test list differs by architecture, so positional
// slices can skip or duplicate cases. Only portable library suites opt into Intel.
// host_restart needs the native reader and engine::work includes ARM64-only checks.
const ARGENTIC_PARTITIONS = ['slice:1/2', 'slice:2/2'];
const intelRuntime = 'kind(lib) & test(/^(engine::(calls|flow|human|route|runtime)|permissions|persistence|process|source|sqlite|tasks)::/)';

function argenticRuntimeFilter(partition) {
  const isolated = isolatedArgenticTests.map(name => `test(=${name})`).join(' | ');
  const shared = `not (binary(=content_reader) | ${isolated})`;
  if (!partition) return shared;
  const selected = partition === ARGENTIC_PARTITIONS[0] ? `(${intelRuntime})` : `not (${intelRuntime})`;
  return `${shared} & ${selected}`;
}

function argenticCiSteps(check, partition) {
  if (!check.args.includes('--all-targets')) return [check];
  if (!check.args.includes('argentic-runtime')) return [withNextest(check)];
  return [
    withNextest(check, ['-E', argenticRuntimeFilter(partition)]),
    step('Run standalone Argentic cases outside the parallel suite', 'bun', [
      argenticScript, 'argentic-runtime', 'test', '--locked', '--lib',
      '--', ...isolatedArgenticTests, '--exact', '--test-threads=1',
    ]),
    // The content reader has its own harness and does not implement libtest listing.
    step('Run standalone Argentic content reader harness', 'bun', [
      argenticScript, 'argentic-runtime', 'test', '--locked', '--test', 'content_reader',
    ]),
  ];
}

function argenticCiPartition(partition) {
  if (partition && !ARGENTIC_PARTITIONS.includes(partition)) throw new Error('Invalid Argentic CI partition');
  const checks = argenticChecks.flatMap(check => argenticCiSteps(check, partition));
  if (!partition) return checks;
  const runtime = checks.find(check =>
    check.args.includes('argentic-runtime') && check.args.includes('nextest'));
  const isIntel = partition === ARGENTIC_PARTITIONS[0];
  const additional = checks.filter(check => check !== runtime &&
    check.args.includes('approval_boundary') === isIntel);
  return [runtime, ...additional];
}
const argenticWindowsChecks = argenticCrates.map((crate) =>
  step(`Check ${crate} Windows targets`, 'bun', [
    argenticScript, crate, 'check', '--locked', '--all-targets',
  ]),
);
const processRecoveryCheck = step('Verify native process interruption recovery', 'bun', [
  'run', 'test:native:process-recovery', '--reuse-native-build',
]);
const headlessHttpCheck = step('Verify headless HTTP transport', 'bun', [
  'run', 'test:e2e:headless', '--reuse-native-build',
]);
const nativeChecks = [sidecarCheck, ...generatedContractChecks, ...argenticChecks, rustTestCheck, rustDocTestCheck, serverTestCheck];

const windowsNativeCheck = step('Check all Windows native targets', 'bun', [
  argenticScript, 'macro', 'check',
  '--locked',
  '--features', 'performance-sqlite',
  '--all-targets',
]);

export const CHECK_PROFILES = Object.freeze([
  'documentation',
  'argentic',
  'argentic-ci',
  'frontend',
  'native',
  'native-core',
  'native-macro',
  'native-contracts',
  'native-tests',
  'sidecar',
  'windows',
  'windows-core',
  'windows-contracts',
  'windows-targets',
  'full',
]);

export function stepsForProfile(profile, options = {}) {
  const skipInstall = options.skipInstall === true;
  const install = skipInstall ? [] : [installStep];
  const serverReference = (options.platform ?? process.platform) === 'linux' ? [serverReferenceCheck] : [];
  const processRecovery = (options.platform ?? process.platform) === 'linux' ? [processRecoveryCheck] : [];

  switch (profile) {
    case 'argentic':
      return [...argenticChecks];
    case 'argentic-ci':
      return argenticCiPartition(options.partition);
    case 'documentation':
      return [...repositoryChecks];
    case 'frontend':
      return [...install, workflowStep, ...repositoryChecks, ...frontendChecks];
    case 'native':
      return [...install, workflowStep, ...repositoryChecks, ...frontendChecks, ...nativeChecks, ...serverReference, headlessHttpCheck, ...processRecovery];
    case 'native-core':
    case 'native-macro':
      return [...install, ...repositoryChecks, architectureCheck, copilotTypecheck, sidecarCheck, ...generatedContractChecks, ...(profile === 'native-core' ? argenticChecks : []), rustTestCheck, rustDocTestCheck, serverTestCheck, ...serverReference, headlessHttpCheck, ...processRecovery];
    case 'native-contracts':
      return [...install, ...repositoryChecks, architectureCheck, copilotTypecheck, sidecarCheck, ...generatedContractChecks, rustDocTestCheck, serverTestCheck, ...serverReference, headlessHttpCheck];
    case 'native-tests':
      return [...install, sidecarCheck, withNextest(rustTestCheck, options.partition ? ['--partition', options.partition] : [])];
    case 'sidecar':
      return [...install, copilotTypecheck, sidecarCheck];
    case 'windows':
      return [...install, workflowStep, ...repositoryChecks, architectureCheck, copilotTypecheck, sidecarCheck, ...generatedContractChecks, ...argenticWindowsChecks, windowsNativeCheck, headlessHttpCheck];
    case 'windows-core':
      return [...install, ...repositoryChecks, architectureCheck, copilotTypecheck, sidecarCheck, ...generatedContractChecks, ...argenticWindowsChecks, windowsNativeCheck, headlessHttpCheck];
    case 'windows-contracts':
      return [...install, workflowStep, ...repositoryChecks, architectureCheck, copilotTypecheck, sidecarCheck, ...generatedContractChecks, headlessHttpCheck];
    case 'windows-targets':
      return [...install, sidecarCheck, ...argenticWindowsChecks, windowsNativeCheck];
    case 'full': {
      return [...install, workflowStep, ...repositoryChecks, ...frontendChecks, ...nativeChecks, ...serverReference, headlessHttpCheck, ...processRecovery];
    }
    default:
      throw new Error(`Unknown CI profile "${profile}". Expected one of: ${CHECK_PROFILES.join(', ')}.`);
  }
}

export function profileForClassification(classification) {
  if (classification.documentation_only) {
    return 'documentation';
  }
  if (classification.native || classification.configuration) {
    return 'full';
  }
  if (classification.frontend) {
    return 'frontend';
  }
  return 'full';
}
