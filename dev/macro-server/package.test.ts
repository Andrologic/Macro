import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPackage, debianVersion, inspectBinary } from './build-package.mjs';
import { debianArchitecture, Sandbox, sandboxProblem } from './sandbox';

const problem = sandboxProblem();
if (problem && process.env.MACRO_SERVER_REQUIRE_SANDBOX === '1') throw new Error(problem);
const supported = describe.skipIf(problem !== null);

const work = mkdtempSync(join(tmpdir(), 'macro-server-test-'));
const gnupg = join(work, 'g');
mkdirSync(gnupg, { mode: 0o700 });
const sandboxes: Sandbox[] = [];

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) sandbox.remove();
});
afterAll(() => {
  if (!problem) spawnSync('gpgconf', ['--homedir', gnupg, '--kill', 'all']);
  rmSync(work, { recursive: true, force: true });
});

function command(name: string, args: string[]) {
  const result = spawnSync(name, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (result.status !== 0) throw new Error(`${name}: ${result.stderr}`);
  return result.stdout;
}

/** Smallest file with a valid ELF header. It is packaged, never executed. */
function program(architecture: string, suffix = '') {
  const header = Buffer.alloc(64);
  header.write('\x7fELF\x02\x01\x01', 'latin1');
  header.writeUInt16LE(2, 16);
  header.writeUInt16LE(architecture === 'arm64' ? 183 : 62, 18);
  header.writeUInt32LE(1, 20);
  header.writeUInt16LE(64, 52);
  const path = join(mkdtempSync(join(work, 'program-')), 'macro-server');
  writeFileSync(path, Buffer.concat([header, Buffer.from(suffix)]));
  return path;
}

function build({ architecture = debianArchitecture, version = '1.2.3', binary = program(architecture) } = {}) {
  return buildPackage({ binary, output: mkdtempSync(join(work, 'output-')), version, epoch: 1_700_000_000 }) as string;
}

const gpg = (...args: string[]) => command('gpg', ['--homedir', gnupg, '--batch', '--quiet', '--no-tty', '--pinentry-mode', 'loopback', '--passphrase', '', ...args]);

/** Throwaway key, created for this run only. */
function signingKey(name: string, time: string[] = []) {
  gpg(...time, '--quick-generate-key', name, 'ed25519', 'sign', '1d');
  const fingerprint = gpg('--with-colons', '--list-keys', `=${name}`).match(/^fpr:+([0-9A-F]+):/m)![1];
  return {
    fingerprint,
    sign(path: string) {
      const signature = `${path}.${fingerprint}.sig`;
      gpg(...time, '--local-user', fingerprint, '--output', signature, '--detach-sign', path);
      return signature;
    },
    keyring() {
      const path = join(work, `${fingerprint}.gpg`);
      rmSync(path, { force: true });
      gpg('--output', path, '--export', fingerprint);
      return path;
    },
  };
}

let sharedKey: ReturnType<typeof signingKey> | undefined;
const trustedKey = () => (sharedKey ??= signingKey('Macro Server test'));

function newSandbox() {
  const sandbox = new Sandbox();
  sandboxes.push(sandbox);
  copyFileSync(join(import.meta.dir, 'install.sh'), join(sandbox.path, 'input/install.sh'));
  return sandbox;
}

function install(sandbox: Sandbox, deb: string, signature = trustedKey().sign(deb), keyring = trustedKey().keyring()) {
  copyFileSync(deb, join(sandbox.path, 'input/server.deb'));
  copyFileSync(signature, join(sandbox.path, 'input/server.sig'));
  copyFileSync(keyring, join(sandbox.path, 'input/key.gpg'));
  return sandbox.run(['sh', '/input/install.sh', '--package', '/input/server.deb', '--signature', '/input/server.sig', '--keyring', '/input/key.gpg']);
}

const spaceId = (sandbox: Sandbox) => sandbox.read('var/lib/macro-server/host/owner-space').match(/ ([a-z2-7]{26})\n$/)![1];
const mode = (sandbox: Sandbox, path: string) => (statSync(join(sandbox.path, 'var/lib/macro-server', path)).mode & 0o7777).toString(8);
const hostUnits = 'macro-server-host.socket macro-server-host.service';
const wanted = (sandbox: Sandbox) => ['sockets', 'multi-user'].flatMap((target) => {
  const path = `etc/systemd/system/${target}.target.wants`;
  return sandbox.exists(path) ? readdirSync(join(sandbox.path, path)) : [];
});
const setup = (sandbox: Sandbox, step: string) => sandbox.run(['macro-server-setup', step]);

function expectNothingInstalled(sandbox: Sandbox) {
  expect(sandbox.exists('usr/lib/macro-server')).toBe(false);
  expect(sandbox.exists('var/lib/macro-server')).toBe(false);
  expect(readdirSync(join(sandbox.path, 'var/tmp'))).toEqual([]);
}

describe('package version', () => {
  test('a preview sorts before its release', () => {
    expect(debianVersion('0.1.8')).toBe('0.1.8');
    expect(debianVersion('0.2.0-rc.1')).toBe('0.2.0~rc.1');
    for (const version of ['1.2', '1.2.3+build', '1.2.3 ', '1.2.3\nDepends: x']) expect(() => debianVersion(version)).toThrow();
  });
});

supported('package', () => {
  test('both architectures are recognised from the program', () => {
    for (const architecture of ['arm64', 'amd64']) {
      const deb = build({ architecture });
      expect(deb).toEndWith(`/macro-server_1.2.3_${architecture}.deb`);
      expect(command('dpkg-deb', ['--field', deb, 'Architecture']).trim()).toBe(architecture);
    }
  });

  test('the content, owners and modes are exact and reproducible', () => {
    const binary = program(debianArchitecture);
    const deb = build({ binary });
    expect(readFileSync(build({ binary })).equals(readFileSync(deb))).toBe(true);
    const files = command('dpkg-deb', ['--contents', deb]).trim().split('\n').map((line) => line.split(/\s+/));
    expect(files.every(([, owner]) => owner === 'root/root')).toBe(true);
    expect(files.filter(([permissions]) => permissions.startsWith('d')).every(([permissions]) => permissions === 'drwxr-xr-x')).toBe(true);
    expect(files.filter(([permissions]) => !permissions.startsWith('d')).map(([permissions, , , , , path]) => `${permissions} ${path}`)).toEqual([
      '-rw-r--r-- ./etc/apparmor.d/macro-server',
      '-rwxr-xr-x ./usr/lib/macro-server/macro-server',
      '-rw-r--r-- ./usr/lib/systemd/system/macro-server-host.service',
      '-rw-r--r-- ./usr/lib/systemd/system/macro-server-host.socket',
      '-rw-r--r-- ./usr/lib/systemd/system/macro-server@.service',
      '-rwxr-xr-x ./usr/sbin/macro-server-setup',
      '-rw-r--r-- ./usr/share/doc/macro-server/copyright',
    ]);
  });

  test('a program that must not be distributed is refused', () => {
    expect(() => inspectBinary(program('arm64', 'foreign read accepted'))).toThrow('reference simulation');
    const script = join(work, 'script');
    writeFileSync(script, '#!/bin/sh\n'.padEnd(100));
    expect(() => inspectBinary(script)).toThrow('64-bit Linux binary');
    // A real program of the machine with a library outside the allowed list.
    expect(() => inspectBinary('/usr/bin/gpg')).toThrow('Unexpected libraries');
  });

  test('the dependencies follow the libraries of the program', () => {
    const { architecture, libraryPackages } = inspectBinary('/usr/bin/openssl');
    expect(architecture).toBe(debianArchitecture);
    expect(libraryPackages).toEqual(['libc6 (>= 2.39)', 'libssl3t64 (>= 3.0.13)']);
    const deb = build({ binary: '/usr/bin/openssl' });
    expect(command('dpkg-deb', ['--field', deb, 'Depends']).trim()).toBe(
      'libc6 (>= 2.39), libssl3t64 (>= 3.0.13), apparmor, bubblewrap (>= 0.9.0), passwd, systemd (>= 255)',
    );
  });

  test('systemd accepts the units and AppArmor the profile', () => {
    const root = join(work, 'verify');
    command('dpkg-deb', ['--extract', build(), root]);
    // Give systemd-analyze an executable with the right name.
    const paths = [
      ['macro-server@.service', 'macro-server@k3v7q2mzt5xw4hbn6rjc2ydfap.service'],
      ['macro-server-host.service', 'macro-server-host.service'],
      ['macro-server-host.socket', 'macro-server-host.socket'],
    ].map(([name, instance]) => {
      const unit = readFileSync(join(root, 'usr/lib/systemd/system', name), 'utf8');
      writeFileSync(join(root, instance), unit.replace('/usr/lib/macro-server/macro-server', join(root, 'usr/lib/macro-server/macro-server')));
      return join(root, instance);
    });
    const result = spawnSync('systemd-analyze', ['verify', '--man=no', '--recursive-errors=no', ...paths], { encoding: 'utf8' });
    expect({ status: result.status, output: result.stderr }).toEqual({ status: 0, output: '' });
    command('apparmor_parser', ['--skip-kernel-load', '--skip-cache', join(root, 'etc/apparmor.d/macro-server')]);
  });

  test('the unit keeps every property of the space contract', () => {
    const contract = readFileSync(join(import.meta.dir, '../../docs/macro-server/spaces.md'), 'utf8').match(/```ini\n([\s\S]+?)```/)![1];
    const unit = readFileSync(join(import.meta.dir, 'package/macro-server@.service'), 'utf8').split('\n');
    for (const line of contract.split('\n').filter((line) => line.includes('='))) {
      if (line.startsWith('RestartPreventExitStatus=')) continue;
      expect(unit).toContain(line);
    }
    expect(unit).toContain('RestartPreventExitStatus=64 69 73 78');
    expect(unit).toContain('Environment=HOME=/var/lib/macro-server/spaces/%i/home');
  });

  test('the host keeps its contract and cannot wait for a space that waits for it', () => {
    const lines = (name: string) => readFileSync(join(import.meta.dir, 'package', name), 'utf8').split('\n');
    const [service, socket, space] = ['macro-server-host.service', 'macro-server-host.socket', 'macro-server@.service'].map(lines);
    for (const line of [
      'Type=notify', 'PrivateNetwork=yes', 'Requires=macro-server-host.socket', 'After=macro-server-host.socket',
      'ReadWritePaths=/etc /var/lib/macro-server', 'RestartPreventExitStatus=64 78', 'WantedBy=multi-user.target',
    ]) expect(service).toContain(line);
    for (const line of ['ListenStream=/run/macro-server/host.sock', 'SocketMode=0666', 'WantedBy=sockets.target']) expect(socket).toContain(line);
    // The host starts these units before it is ready.
    expect(space.filter((line) => line.includes('macro-server-host'))).toEqual([]);
    expect([...service, ...socket].filter((line) => /^(Before|After|Requires|Wants|BindsTo|PartOf)=.*macro-server@/.test(line))).toEqual([]);
  });
});

supported('signature', () => {
  test('an altered package, another key or a missing signature installs nothing', () => {
    const sandbox = newSandbox();
    const deb = build();
    const signature = trustedKey().sign(deb);
    const altered = `${deb}.altered`;
    writeFileSync(altered, Buffer.concat([readFileSync(deb), Buffer.from('\n')]));
    const other = signingKey('Macro Server other');
    const empty = join(work, 'empty');
    writeFileSync(empty, '');
    for (const result of [install(sandbox, altered, signature), install(sandbox, deb, other.sign(deb)), install(sandbox, deb, empty)]) {
      expect(result.status).toBe(1);
      expect(result.output).toContain('signature is invalid');
      expectNothingInstalled(sandbox);
    }
  });

  test('an expired or revoked key and several signatures are refused', () => {
    const sandbox = newSandbox();
    const deb = build();
    const expired = signingKey('Macro Server expired', ['--faked-system-time', '20250101T000000']);
    const revoked = signingKey('Macro Server revoked');
    const revokedSignature = revoked.sign(deb);
    const certificate = join(work, 'revocation');
    writeFileSync(certificate, readFileSync(join(gnupg, 'openpgp-revocs.d', `${revoked.fingerprint}.rev`), 'utf8').replace(':-----BEGIN', '-----BEGIN'));
    gpg('--import', certificate);
    const double = join(work, 'double');
    writeFileSync(double, Buffer.concat([readFileSync(trustedKey().sign(deb)), readFileSync(revokedSignature)]));
    for (const result of [
      install(sandbox, deb, expired.sign(deb), expired.keyring()),
      install(sandbox, deb, revokedSignature, revoked.keyring()),
      install(sandbox, deb, double),
    ]) {
      expect(result.status).toBe(1);
      expect(result.output).toContain('Nothing was installed');
      expectNothingInstalled(sandbox);
    }
  });

  test('a signed package for another architecture or system is refused', () => {
    const sandbox = newSandbox();
    const other = debianArchitecture === 'arm64' ? 'amd64' : 'arm64';
    expect(install(sandbox, build({ architecture: other })).output).toContain('another architecture');
    sandbox.write('etc/os-release', 'ID=ubuntu\nVERSION_ID="22.04"\n');
    expect(install(sandbox, build()).output).toContain('only Ubuntu 24.04');
    expectNothingInstalled(sandbox);
  });

  test('missing, repeated and unknown options are refused', () => {
    const sandbox = newSandbox();
    for (const options of [[], ['--package', 'a'], ['--package', 'a', '--package', 'b'], ['--force', 'yes'], ['--package', '']]) {
      expect(sandbox.run(['sh', '/input/install.sh', ...options]).status).toBe(64);
    }
  });
});

supported('installation', () => {
  test('the space is prepared, but nothing is enabled or announced while the server cannot serve it', () => {
    const sandbox = newSandbox();
    const result = install(sandbox, build());
    expect(result.status).toBe(69);
    expect(result.output).toContain(`Package signed by ${trustedKey().fingerprint}.`);
    expect(result.output).toContain('cannot serve a space yet');
    expect(result.output).not.toMatch(/https?:|macro:\/\//);

    const id = spaceId(sandbox);
    const unit = `macro-server@${id}.service`;
    expect(sandbox.calls('systemctl')).toEqual([
      "systemctl list-units --plain --no-legend --state=active,activating,reloading,deactivating macro-server@*.service macro-server-host.service macro-server-host.socket",
      'systemctl daemon-reload', 'systemctl is-active --quiet macro-server-host.service', 'systemctl start macro-server-host.service',
      `systemctl is-active --quiet ${unit}`, `systemctl show --property=ExecMainStatus --value ${unit}`,
      `systemctl stop ${hostUnits}`, `systemctl disable ${hostUnits}`, `systemctl stop ${unit}`, `systemctl disable ${unit}`,
    ]);
    expect(sandbox.calls('apparmor_parser')).toHaveLength(1);
    expect(sandbox.exists('etc/systemd/system/multi-user.target.wants')).toBe(false);
    expect(readdirSync(join(sandbox.path, 'var/tmp'))).toEqual([]);

    expect(sandbox.read('etc/passwd')).toContain(`\nms-${id}:x:70000:70000::/var/lib/macro-server/spaces/${id}/home:/usr/sbin/nologin\n`);
    expect(sandbox.read('etc/shadow')).toContain(`\nms-${id}:!:`);
    expect(statSync(join(sandbox.path, 'etc/passwd')).mode & 0o777).toBe(0o644);
    expect(statSync(join(sandbox.path, 'usr/lib/macro-server')).mode & 0o777).toBe(0o755);
    expect(['.', 'host', 'keys', 'policy', 'spaces', `spaces/${id}`].map((path) => mode(sandbox, path))).toEqual(['711', '700', '700', '711', '711', '700']);
    const names = readdirSync(join(sandbox.path, 'var/lib/macro-server/spaces', id)).sort();
    expect(names).toEqual(['config', 'connect', 'data', 'home', 'logs', 'staging', 'vault']);
    for (const name of names) expect(mode(sandbox, `spaces/${id}/${name}`)).toBe('700');
    expect([mode(sandbox, `keys/${id}.cred`), mode(sandbox, `policy/${id}.json`)]).toEqual(['600', '640']);
    expect(sandbox.calls('chown')).toEqual([
      `chown -R -- 70000:70000 /var/lib/macro-server/spaces/.new-${id}`,
      `chown -- 0:70000 /var/lib/macro-server/policy/.new-${id}`,
    ]);
    expect(JSON.parse(sandbox.read(`var/lib/macro-server/policy/${id}.json`))).toEqual({
      v: 1, spaceId: id, revision: 1, kind: 'owner', account: null, admission: 'closed', reason: 'associationRequired',
    });
  });

  test('the vault key is 32 bytes, bound to its name and never printed', () => {
    const sandbox = newSandbox();
    const result = install(sandbox, build());
    const path = `/var/lib/macro-server/keys/${spaceId(sandbox)}.cred`;
    expect(sandbox.run(['sh', '-c', `systemd-creds decrypt --name=space-kek ${path} - | wc -c`]).output.trim()).toBe('32');
    expect(sandbox.run(['systemd-creds', 'decrypt', '--name=other', path, '-']).status).not.toBe(0);
    const key = sandbox.run(['sh', '-c', `systemd-creds decrypt --name=space-kek ${path} - | base64 -w0`]).output;
    expect(result.output).not.toContain(key);
    expect(sandbox.read('run/test/calls')).not.toContain(key);
  });

  test('without its configuration, the host is not started and the installation can continue later', () => {
    const sandbox = newSandbox();
    rmSync(join(sandbox.path, 'etc/macro-server/host.json'));
    sandbox.startStatus(0);
    const result = install(sandbox, build());
    expect(result.status).toBe(1);
    expect(result.output).toContain('/etc/macro-server/host.json is missing');
    expect(sandbox.calls('systemctl').slice(-1)).toEqual(['systemctl daemon-reload']);
    const id = spaceId(sandbox);
    sandbox.write('etc/macro-server/host.json', '{}');
    expect(setup(sandbox, 'start').status).toBe(0);
    expect(spaceId(sandbox)).toBe(id);
  });

  test('a host that does not start is stopped with its socket', () => {
    const sandbox = newSandbox();
    sandbox.startStatus(0);
    sandbox.write('run/test/host-status', '1\n');
    const result = install(sandbox, build());
    expect(result.status).toBe(1);
    expect(result.output).toContain('macro-server-host.service did not start');
    expect(sandbox.calls('systemctl')).toContain(`systemctl stop ${hostUnits}`);
    expect(wanted(sandbox)).toEqual([]);
  });

  test('a host that already serves other spaces is not stopped by a failure', () => {
    const sandbox = newSandbox();
    sandbox.write('run/test/host-running', '');
    expect(install(sandbox, build()).status).toBe(69);
    expect(sandbox.calls('systemctl stop')).toEqual([`systemctl stop macro-server@${spaceId(sandbox)}.service`]);
  });

  test('a working host is started, then enabled, without inventing an association link', () => {
    const sandbox = newSandbox();
    sandbox.startStatus(0);
    const result = install(sandbox, build());
    expect(result.status).toBe(0);
    expect(result.output).toContain('no association link');
    // Only the host starts and enables the unit of the space.
    const unit = `macro-server@${spaceId(sandbox)}.service`;
    expect(sandbox.calls('systemctl').slice(-3)).toEqual([
      'systemctl start macro-server-host.service', `systemctl is-active --quiet ${unit}`, `systemctl enable ${hostUnits}`,
    ]);
    expect(wanted(sandbox)).toEqual(['macro-server-host.socket', 'macro-server-host.service']);
  });

  test('a failed upgrade disables the units that were enabled', () => {
    const sandbox = newSandbox();
    sandbox.startStatus(0);
    expect(install(sandbox, build()).status).toBe(0);
    const unit = `macro-server@${spaceId(sandbox)}.service`;
    sandbox.startStatus(69);
    expect(install(sandbox, build({ version: '1.2.4' })).status).toBe(69);
    expect(sandbox.calls('systemctl').slice(-2)).toEqual([`systemctl stop ${unit}`, `systemctl disable ${unit}`]);
    expect(wanted(sandbox)).toEqual([]);
  });

  test('another failure leaves the unit disabled', () => {
    const sandbox = newSandbox();
    sandbox.startStatus(78);
    const result = install(sandbox, build());
    expect(result.status).toBe(1);
    expect(result.output).toContain('did not start');
    expect(sandbox.calls('systemctl enable')).toEqual([]);
  });

  test('repeating the installation keeps the same space, account and key', () => {
    const sandbox = newSandbox();
    install(sandbox, build());
    const id = spaceId(sandbox);
    const key = readFileSync(join(sandbox.path, `var/lib/macro-server/keys/${id}.cred`));
    const accounts = sandbox.read('etc/passwd');
    expect(install(sandbox, build({ version: '1.2.4' })).status).toBe(69);
    expect(spaceId(sandbox)).toBe(id);
    expect(readFileSync(join(sandbox.path, `var/lib/macro-server/keys/${id}.cred`)).equals(key)).toBe(true);
    expect(sandbox.read('etc/passwd')).toBe(accounts);
    expect(readdirSync(join(sandbox.path, 'var/lib/macro-server/spaces'))).toEqual([id]);
  });

  test('an older version or an update of a running space is refused', () => {
    const sandbox = newSandbox();
    install(sandbox, build());
    const status = sandbox.read('var/lib/dpkg/status');
    expect(install(sandbox, build({ version: '1.2.2' })).status).not.toBe(0);
    sandbox.write('run/test/running', 'macro-server@x.service loaded active running x\n');
    expect(install(sandbox, build({ version: '1.2.4' })).output).toContain('a space is running');
    expect(sandbox.read('var/lib/dpkg/status')).toBe(status);
  });

  test('removal stops and disables the spaces, and even a purge keeps the data', () => {
    const sandbox = newSandbox();
    sandbox.startStatus(0);
    install(sandbox, build());
    const id = spaceId(sandbox);
    // As the host does once the space is ready.
    sandbox.run(['systemctl', 'enable', `macro-server@${id}.service`]);
    expect(sandbox.run(['dpkg', '--remove', 'macro-server']).status).toBe(0);
    expect(sandbox.calls('systemctl').slice(-6)).toEqual([
      `systemctl stop ${hostUnits}`, 'systemctl stop macro-server@*.service', 'systemctl disable macro-server-host.socket',
      'systemctl disable macro-server-host.service', `systemctl disable macro-server@${id}.service`, 'systemctl daemon-reload',
    ]);
    expect(wanted(sandbox)).toEqual([]);
    const purge = sandbox.run(['dpkg', '--purge', 'macro-server']);
    expect(purge.status).toBe(0);
    expect(purge.output).toContain('are kept');
    expect(sandbox.exists('etc/apparmor.d/macro-server')).toBe(false);
    expect(sandbox.exists(`var/lib/macro-server/keys/${id}.cred`)).toBe(true);
    expect(sandbox.exists(`var/lib/macro-server/spaces/${id}/data`)).toBe(true);
  });
});

supported('preparation', () => {
  function installed() {
    const sandbox = newSandbox();
    install(sandbox, build());
    return { sandbox, id: spaceId(sandbox) };
  }

  test('an interrupted preparation continues with the same identifier', () => {
    const sandbox = newSandbox();
    sandbox.write('run/test/fail-creds', '');
    expect(install(sandbox, build()).status).toBe(1);
    const id = spaceId(sandbox);
    expect(sandbox.read('var/lib/macro-server/host/owner-space')).toBe(`provisioning ${id}\n`);
    expect(sandbox.exists(`var/lib/macro-server/policy/${id}.json`)).toBe(false);
    expect(setup(sandbox, 'start').output).toContain('not prepared');
    rmSync(join(sandbox.path, 'run/test/fail-creds'));
    expect(setup(sandbox, 'prepare')).toEqual({ status: 0, output: `The private space ${id} is ready.\n` });
    expect(sandbox.read('var/lib/macro-server/host/owner-space')).toBe(`prepared ${id}\n`);
    expect(sandbox.read('etc/passwd').match(/^ms-/gm)).toHaveLength(1);
  });

  test('setup leaves the imported owner to the host and never recreates a lost database', () => {
    const { sandbox, id } = installed();
    const host = join(sandbox.path, 'var/lib/macro-server/host');
    renameSync(join(host, 'owner-space'), join(host, 'owner-imported'));
    sandbox.write('var/lib/macro-server/host/host.db', 'synthetic database', 0o600);
    expect(setup(sandbox, 'prepare').status).toBe(0);
    const policy = join(host, '../policy', id + '.json');
    renameSync(policy, join(host, '../policy', '.closed-' + id));
    expect(setup(sandbox, 'prepare').status).toBe(0);
    expect(readdirSync(join(host, '../policy'))).toEqual(['.closed-' + id]);
    expect(setup(sandbox, 'start').status).toBe(69);
    expect(sandbox.calls('systemctl start').every((call) => call === 'systemctl start macro-server-host.service')).toBe(true);
    rmSync(join(host, 'host.db'));
    expect(setup(sandbox, 'prepare').status).toBe(1);
    expect(readdirSync(join(host, '../spaces'))).toEqual([id]);
    expect(readdirSync(host)).toEqual(['owner-imported']);
  });

  test('a lost key, policy, root or record is reported and never recreated', () => {
    for (const lost of ['keys/ID.cred', 'policy/ID.json', 'spaces/ID', 'host/owner-space']) {
      const { sandbox, id } = installed();
      const path = join(sandbox.path, 'var/lib/macro-server', lost.replace('ID', id));
      rmSync(path, { recursive: true });
      const result = setup(sandbox, 'prepare');
      expect(result.status).toBe(1);
      expect(result.output).toContain('missing');
      expect(sandbox.exists(join('var/lib/macro-server', lost.replace('ID', id)))).toBe(false);
    }
  });

  test('a link, a wrong mode, an altered record or a foreign account is refused', () => {
    const cases: [string, (path: string, id: string, sandbox: Sandbox) => void][] = [
      ['symbolic link', (path, id) => {
        rmSync(join(path, 'spaces', id), { recursive: true });
        symlinkSync('/etc', join(path, 'spaces', id));
      }],
      ['mode is wrong', (path) => command('chmod', ['755', join(path, 'keys')])],
      ['is invalid', (path) => writeFileSync(join(path, 'host/owner-space'), 'prepared ../../../../../../../etc/x\n')],
      ['not created by Macro Server', (_, id, sandbox) => sandbox.write('etc/passwd', `ms-${id}:x:1000:1000::/home/x:/bin/sh\n`)],
    ];
    for (const [message, damage] of cases) {
      const { sandbox, id } = installed();
      damage(join(sandbox.path, 'var/lib/macro-server'), id, sandbox);
      const result = setup(sandbox, 'prepare');
      expect(result.status).toBe(1);
      expect(result.output).toContain(message);
    }
  });

  test('a missing or renumbered service group prevents reuse', () => {
    const { sandbox, id } = installed();
    for (const group of ['', `ms-${id}:x:70001:\n`]) {
      sandbox.write('etc/group', `root:x:0:\n${group}`);
      expect(setup(sandbox, 'prepare').output).toContain('missing or has the wrong GID');
    }
  });

  test('required private directories are checked without repairing a damaged space', () => {
    const { sandbox, id } = installed();
    const root = join(sandbox.path, 'var/lib/macro-server/spaces', id);
    for (const name of ['data', 'config', 'home']) {
      command('chmod', ['755', join(root, name)]);
      expect(setup(sandbox, 'prepare').status).toBe(1);
      command('chmod', ['700', join(root, name)]);
    }
    rmSync(join(root, 'data'), { recursive: true });
    expect(setup(sandbox, 'prepare').status).toBe(1);
    expect(readdirSync(root)).not.toContain('data');
  });

  test('a UID already used in the range is skipped', () => {
    const sandbox = newSandbox();
    sandbox.write('etc/group', 'root:x:0:\nother:x:70004:\n');
    install(sandbox, build());
    expect(sandbox.read('etc/passwd')).toContain(':70005:70005:');
  });

  test('only root can prepare a space', () => {
    const { sandbox } = installed();
    expect(sandbox.run(['macro-server-setup', 'prepare'], { uid: 1000 }).output).toContain('as root');
  });

  // Needs a compiled server: MACRO_SERVER_TEST_BINARY=<program> bun test dev/macro-server
  test.skipIf(!process.env.MACRO_SERVER_TEST_BINARY)('the real server accepts the prepared policy, root and key, then says it cannot serve', () => {
    const sandbox = newSandbox();
    install(sandbox, build({ binary: process.env.MACRO_SERVER_TEST_BINARY! }));
    const id = spaceId(sandbox);
    const root = `/var/lib/macro-server/spaces/${id}`;
    mkdirSync(join(sandbox.path, 'run/credentials'), { mode: 0o700 });
    sandbox.run(['systemd-creds', 'decrypt', '--name=space-kek', `/var/lib/macro-server/keys/${id}.cred`, '/run/credentials/space-kek']);
    const open = () => sandbox.runAsSpace(['/usr/lib/macro-server/macro-server', 'space', '--space-id', id, '--root', root], 70000, {
      HOME: `${root}/home`, CREDENTIALS_DIRECTORY: '/run/credentials',
    });
    // Without the policy that setup wrote, nothing is opened.
    const policy = join(sandbox.path, `var/lib/macro-server/policy/${id}.json`);
    renameSync(policy, `${policy}.lost`);
    const refused = open();
    expect(refused.output).toContain('SPACE_ADMISSION_CLOSED');
    expect(refused.status).toBe(78);
    expect(readdirSync(join(sandbox.path, root, 'data'))).toEqual([]);
    renameSync(`${policy}.lost`, policy);

    const result = open();
    expect(result.output).toContain(`of space ${id} is valid`);
    expect(result.status).toBe(69);
    expect(setup(sandbox, 'prepare').status).toBe(0);
    expect(open()).toEqual(result);
  }, 120_000); // Packaging a debug build takes a while.

  test.skipIf(!process.env.MACRO_SERVER_TEST_BINARY)('the real host takes over the prepared space, answers on the socket of systemd and stops cleanly', () => {
    const sandbox = newSandbox();
    install(sandbox, build({ binary: process.env.MACRO_SERVER_TEST_BINARY! }));
    const id = spaceId(sandbox);
    sandbox.startStatus(0);
    copyFileSync(join(import.meta.dir, 'activate.py'), join(sandbox.path, 'input/activate.py'));
    const library = Object.entries(sandbox.ownersLibrary()).map(([name, value]) => `${name}=${value}`);
    const activate = () => sandbox.run(['python3', '-I', '/input/activate.py', ...library]);
    for (let start = 0; start < 2; start++) {
      const calls = sandbox.calls('systemctl').length;
      // Root administers the machine, but has no space of its own.
      expect(activate()).toEqual({ status: 0, output: 'READY=1 {"code":"FORBIDDEN","v":1} STOPPING=1 0\n' });
      expect(sandbox.calls('systemctl').slice(calls)).toEqual([
        `systemctl start macro-server@${id}.service`, `systemctl enable macro-server@${id}.service`,
      ]);
      expect(readdirSync(join(sandbox.path, 'var/lib/macro-server/host')).sort()).toEqual(['host.db', 'machine.key', 'owner-imported']);
      expect(setup(sandbox, 'prepare').status).toBe(0);
    }
    // A space that does not start is reported, and the host still answers.
    sandbox.startStatus(69);
    const degraded = activate();
    expect(degraded.status).toBe(0);
    expect(degraded.output).toContain(`space ${id} needs attention: HOST_SYSTEM_FAILED`);
    expect(degraded.output).toContain('{"code":"FORBIDDEN","v":1} STOPPING=1 0');
  }, 120_000);
});
