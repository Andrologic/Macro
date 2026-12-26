#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';
import { stopProcesses } from './processes.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const temporary = mkdtempSync(path.join(tmpdir(), 'macro-process-recovery-'));
const logRoot = process.env.MACRO_RECOVERY_LOG_DIR || temporary;
mkdirSync(logRoot, { recursive: true });
const helperSource = readFileSync(path.join(repository, 'src-tauri/src/process_recovery_transport.rs'));
const helperHash = createHash('sha256').update(helperSource).digest('hex');
const helper = path.join(temporary, 'native-transport');
const timeoutMs = 60_000;
const checkpoints = { file: 'file-effect-before-receipt', response: 'failed-response-retained' };
const scenarios = ['file', 'response'];

async function buildHelper() {
  // The CI profile already built the sidecars and tested this exact Cargo
  // configuration, including the locked Argentic editor-parity sources.
  const reuseNativeBuild = process.argv.includes('--reuse-native-build');
  const [command, ...args] = reuseNativeBuild
    ? ['bun', 'dev/ci/argentic.mjs', 'macro', 'test', '--features', 'performance-sqlite']
    : ['cargo', 'test', '--manifest-path', 'src-tauri/Cargo.toml'];
  const env = reuseNativeBuild
    ? process.env
    : { ...process.env, TAURI_CONFIG: JSON.stringify({ bundle: { externalBin: [] } }) };
  const build = spawn(command, [...args, '--locked', '--lib', '--no-run', '--message-format=json', '-j1'], {
    cwd: repository, env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const buildExit = new Promise((resolve, reject) => { build.once('error', reject); build.once('close', resolve); });
  let executable;
  for await (const line of createInterface({ input: build.stdout })) {
    const record = JSON.parse(line);
    if (record.reason === 'compiler-message' && record.message.rendered) process.stderr.write(record.message.rendered);
    if (record.reason === 'compiler-artifact' && record.target.name === 'macro_lib' && record.profile.test && record.executable) executable = record.executable;
  }
  const status = await buildExit;
  assert.equal(status, 0, 'Native recovery helper build failed');
  assert(executable, 'Cargo did not report the native test executable');
  copyFileSync(executable, helper);
  console.log(`Native helper copied privately, sha256=${createHash('sha256').update(readFileSync(helper)).digest('hex')}`);
}

function fixture(scenario) {
  const root = path.join(temporary, scenario);
  mkdirSync(root);
  for (const directory of ['home', 'config', 'data']) mkdirSync(path.join(root, directory));
  return root;
}

function snapshot(root, scenario) {
  const db = new Database(path.join(root, 'macro.db'), { readonly: true });
  try {
    if (scenario === 'file') return {
      file: readFileSync(path.join(root, 'effect.txt'), 'utf8'),
      invocations: db.query('SELECT status, receipt_id FROM tool_invocations').all(),
    };
    return {
      messages: db.query('SELECT id, content, hidden_context, generation_attempts_json FROM messages WHERE role = \'assistant\' ORDER BY id').all(),
      storage: JSON.parse(readFileSync(path.join(root, 'local-storage.json'), 'utf8')),
    };
  } finally { db.close(); }
}

function assertBoundary(root, scenario) {
  const state = snapshot(root, scenario);
  if (scenario === 'file') {
    assert.equal(state.file, 'effect\n');
    assert.deepEqual(state.invocations, [{ status: 'pending', receipt_id: null }]);
  } else {
    const { messageId } = JSON.parse(readFileSync(path.join(root, 'fixture.json'), 'utf8'));
    assert.equal(state.messages.find(message => message.id === messageId)?.content, '');
    const responses = JSON.parse(state.storage.macro_chat_unsaved_assistant_responses_v1);
    assert.equal(responses[messageId].id, messageId);
    assert.equal(responses[messageId].content, 'Response retained across process death.');
    assert.equal(responses[messageId].persistence_state, 'failed');
  }
  return state;
}

async function runPhase(root, scenario, phase) {
  const env = {
    PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
    HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
    MACRO_CONFIG_DIR: path.join(root, 'config'), MACRO_RECOVERY_ROOT: root,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', RUST_LOG: 'error',
  };
  const native = spawn(helper, ['--ignored', '--exact', 'process_recovery_transport::native_transport', '--nocapture', '--test-threads=1'], {
    cwd: root, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const worker = spawn(process.execPath, [path.join(repository, 'dev/e2e/process-recovery/worker.ts'), root, scenario, phase], {
    cwd: root, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const processes = [native, worker];
  const groups = processes.map(child => child.pid).filter(Number.isInteger);
  let log = '';
  let finished = false;
  let reachedBoundary = false;
  let complete;
  let fail;
  const completion = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  const exits = processes.map(child => new Promise(resolve => {
    child.once('error', error => { fail(error); resolve({ code: null, signal: null }); });
    child.once('exit', (code, signal) => {
      log += `exit pid=${child.pid} code=${code} signal=${signal}\n`;
      if (!finished) fail(new Error(`${scenario}/${phase}: child ${child.pid} exited before checkpoint, code=${code}, signal=${signal}`));
      resolve({ code, signal });
    });
  }));
  const timer = setTimeout(() => fail(new Error(`${scenario}/${phase}: no explicit completion within ${timeoutMs} ms`)), timeoutMs);
  for (const child of processes) child.stderr.on('data', chunk => { log += chunk; });
  const nativeLines = createInterface({ input: native.stdout });
  const workerLines = createInterface({ input: worker.stdout });
  nativeLines.on('line', line => {
    log += `native ${line}\n`;
    const marker = line.indexOf('MACRO_RECOVERY:');
    if (marker < 0) return;
    try {
      const response = JSON.parse(line.slice(marker + 'MACRO_RECOVERY:'.length));
      if ('ready' in response) {
        assert.equal(response.ready, native.pid);
        assert.equal(response.sourceHash, helperHash, 'Native helper/source mismatch');
      } else worker.stdin.write(`${JSON.stringify(response)}\n`);
    } catch (error) { fail(error); }
  });
  workerLines.on('line', line => {
    log += `worker ${line}\n`;
    if (!line.startsWith('MACRO_WORKER:')) return;
    try {
      const request = JSON.parse(line.slice('MACRO_WORKER:'.length));
      if ('command' in request) native.stdin.write(`${JSON.stringify(request)}\n`);
      else if ('boundary' in request) {
        assert.equal(phase, 'crash');
        assert.equal(request.boundary, checkpoints[scenario]);
        complete(request.boundary);
      } else if ('complete' in request) {
        assert.notEqual(phase, 'crash');
        finished = true;
        complete(request.complete);
      }
    } catch (error) { fail(error); }
  });
  // Cleanup can close a pipe after its peer exits. The root error stays in completion.
  for (const child of processes) child.stdin.on('error', error => { if (!finished) fail(error); });
  try {
    const point = await completion;
    if (phase === 'crash') { reachedBoundary = true; assertBoundary(root, scenario); }
    console.log(`${scenario}/${phase}: ${point}`);
  } catch (error) {
    throw new Error(`${error.message}\n${log.slice(-24000)}`, { cause: error });
  } finally {
    finished = true;
    clearTimeout(timer);
    try {
      const stopped = await stopProcesses(groups, exits, root);
      log += `owned process groups ${JSON.stringify(stopped.groups)}; no live fixture process remains\n`;
      if (reachedBoundary) assert(stopped.statuses.every(status => status.signal === 'SIGKILL'), 'The crash must kill both real processes');
    } finally {
      nativeLines.close(); workerLines.close();
      writeFileSync(path.join(logRoot, `${scenario}-${phase}.log`), log);
    }
  }
}

try {
  assert.equal(process.platform, 'linux', 'This recovery profile requires Linux process ownership inspection');
  await buildHelper();
  for (const scenario of scenarios) {
    const root = fixture(scenario);
    await runPhase(root, scenario, 'crash');
    const interrupted = assertBoundary(root, scenario);
    await runPhase(root, scenario, 'resume');
    const resumed = snapshot(root, scenario);
    if (scenario === 'file') assert.equal(resumed.file, interrupted.file);
    await runPhase(root, scenario, 'again');
    assert.deepEqual(snapshot(root, scenario), resumed, `${scenario}: second restart changed durable state`);
  }
  console.log('Two native process-recovery scenarios passed, including second restart and process cleanup.');
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
