import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  macroServerDeviceKey, macroServerOpen, macroServerSeal, pilotSecretDelete, pilotSecretRead,
  pilotSecretWrite, pilotVaultActivate, pilotVaultInvalidate, stateGetSnapshot, stateSetValue,
} from '../../../src/services/tauriIpc';

export const nativeDependencies = {
  getStateSnapshot: stateGetSnapshot, setStateValue: stateSetValue,
  secretRead: pilotSecretRead, secretWrite: pilotSecretWrite, secretDelete: pilotSecretDelete,
  vaultActivate: pilotVaultActivate, vaultInvalidate: pilotVaultInvalidate,
  serverDeviceKey: macroServerDeviceKey, serverOpen: macroServerOpen, serverSeal: macroServerSeal,
};

// The Rust loop executes one invoke at a time and replies in input order.
export function startDesktopIpc(binary: string, directory: string) {
  const test = 'commands::pilot_secrets::tests::desktop_relay::native_transport';
  const child = spawn(binary, ['--ignored', '--exact', test, '--nocapture', '--test-threads=2'], {
    env: { ...process.env, MACRO_DESKTOP_TEST_ROOT: directory }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending: Array<{ resolve(value: unknown): void; reject(error: unknown): void }> = [];
  const prefix = 'MACRO_DESKTOP:';
  createInterface({ input: child.stdout }).on('line', line => {
    if (!line.startsWith(prefix)) return;
    const result = JSON.parse(line.slice(prefix.length));
    const call = pending.shift()!;
    if ('error' in result) call.reject(result.error);
    else call.resolve(result.value);
  });
  const fail = (error: Error) => {
    for (const call of pending.splice(0)) call.reject(error);
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise<number | null>(resolve => child.once('close', code => {
    fail(new Error('Desktop IPC closed'));
    resolve(code);
  }));
  return {
    invoke(command: string, args = {}) {
      return new Promise<unknown>((resolve, reject) => {
        if (!child.stdin.writable) return reject(new Error('Desktop IPC unavailable'));
        pending.push({ resolve, reject });
        child.stdin.write(JSON.stringify({ command, args }) + '\n');
      });
    },
    async stop() {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000);
      try {
        if (await closed !== 0) throw new Error('Desktop IPC failed');
      } finally { clearTimeout(timeout); }
    },
  };
}
