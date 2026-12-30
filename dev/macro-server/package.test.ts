import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildPackage, debianVersion, inspectBinary } from './build-package.mjs';
import { checkDistribution, installationCommand, prepareDistribution } from './distribution.mjs';
import { argenticRevision, checkout, sourceEvidence } from './sources.mjs';
import { formatNotices, licenseFiles } from './licenses.mjs';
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
  if (Bun.which('gpgconf')) spawnSync('gpgconf', ['--homedir', gnupg, '--kill', 'all']);
  rmSync(work, { recursive: true, force: true });
});

function command(name: string, args: string[], cwd?: string) {
  const result = spawnSync(name, args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (result.status !== 0) throw new Error(`${name}: ${result.stderr}`);
  return result.stdout;
}

/** Small ELF fixtures for packaging only. They are never executed. */
function elfHeader(architecture: string) {
  const header = Buffer.alloc(64);
  header.write('\x7fELF\x02\x01\x01', 'latin1');
  header.writeUInt16LE(2, 16);
  header.writeUInt16LE(architecture === 'arm64' ? 183 : 62, 18);
  header.writeUInt32LE(1, 20);
  header.writeUInt16LE(64, 52);
  return header;
}

function commandHelper(architecture: string) {
  const header = elfHeader(architecture);
  const segment = Buffer.alloc(56);
  const diagnostic = Buffer.from('Landlock is required but unavailable');
  header.writeBigUInt64LE(BigInt(header.length), 32);
  header.writeUInt16LE(segment.length, 54);
  header.writeUInt16LE(1, 56);
  segment.writeUInt32LE(1, 0); // PT_LOAD
  segment.writeBigUInt64LE(BigInt(header.length + segment.length), 8);
  segment.writeBigUInt64LE(BigInt(diagnostic.length), 32);
  return Buffer.concat([header, segment, diagnostic]);
}

function program(architecture: string, suffix = '', helper = commandHelper(architecture)) {
  const path = join(mkdtempSync(join(work, 'program-')), 'macro-server');
  writeFileSync(path, Buffer.concat([elfHeader(architecture), Buffer.from(suffix), helper]));
  return path;
}

function build({ architecture = debianArchitecture, version = '1.2.3', binary = program(architecture), revision = 'a'.repeat(40), notices = { thirdParty: 'Synthetic notices\n', rust: '<p>Synthetic</p>\n' } } = {}) {
  return buildPackage({ binary, output: mkdtempSync(join(work, 'output-')), version, epoch: 1_700_000_000, revision, notices }) as string;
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
      rmSync(signature, { force: true });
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

/** What the maintainer does with the real key. */
function signDistribution(directory: string, names: string[], key = trustedKey()) {
  for (const name of names) renameSync(key.sign(join(directory, name)), join(directory, `${name}.sig`));
  copyFileSync(key.keyring(), join(directory, 'macro-server.gpg'));
}

function gpgSecretKey(fingerprint: string) {
  const path = join(work, 'secret');
  gpg('--output', path, '--export-secret-keys', fingerprint);
  return readFileSync(path);
}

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

describe('licenses', () => {
  function crate(name: string, files: Record<string, string>, extra = {}) {
    const directory = mkdtempSync(join(work, 'crate-'));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(directory, path, '..'), { recursive: true });
      writeFileSync(join(directory, path), content);
    }
    return { name, version: '1.0.0', license: 'MIT', repository: `https://example.test/${name}`, source: `https://example.test/${name}/1.0.0`, directory, ...extra };
  }

  test('the texts of a crate and of the sources it bundles are kept, once each', () => {
    const first = crate('first', {
      'LICENSE-MIT': 'Shared text  \r\n', 'src/bundled/COPYING': 'Bundled text', LICENSES: 'List', 'LICENSE.rs': 'code', 'tests/LICENSE': 'test data', '.github/LICENSE': 'tool',
    });
    expect(licenseFiles(first.directory)).toEqual(['LICENSE-MIT', 'LICENSES', 'src/bundled/COPYING']);
    expect(licenseFiles(crate('reuse', { 'LICENSES/MIT.txt': 'x' }).directory)).toEqual(['LICENSES/MIT.txt']);
    const second = crate('second', { LICENSE: 'Shared text\n' });
    // Published without its text, unlike another crate of the same sources.
    const third = crate('third', { 'README.md': '' }, { repository: second.repository });
    const notices = formatNotices([third, second, first]);
    expect(notices.match(/^Shared text$/gm)).toHaveLength(1);
    expect(notices).toContain('first 1.0.0 (LICENSE-MIT)\nsecond 1.0.0 (LICENSE)\nthird 1.0.0 (LICENSE)\n===');
    expect(notices).toContain('\nBundled text\n');
    expect(notices).toContain('first 1.0.0\n    License: MIT\n    Source: https://example.test/first/1.0.0');
    expect(formatNotices([first, second, third])).toBe(notices);
  });

  test('a missing or empty text, or a license that nobody reviewed, stops the build', () => {
    expect(() => formatNotices([crate('bare', {})])).toThrow('has no license text');
    expect(() => formatNotices([crate('empty', { LICENSE: '\n' })])).toThrow('empty license text');
    for (const license of ['SSPL-1.0', 'MIT OR GPL-2.0-only', '', null]) {
      expect(() => formatNotices([crate('other', { LICENSE: 'x' }, { license })])).toThrow('was not reviewed');
    }
    for (const license of ['MIT/Apache-2.0', '(MIT OR Apache-2.0) AND Unicode-3.0', 'Apache-2.0 WITH LLVM-exception']) {
      expect(formatNotices([crate('known', { LICENSE: 'x' }, { license })])).toContain(license);
    }
  });
});

const addresses = { from: 'https://downloads.example/releases/1.2.3/', relay: 'https://relay.example:8443', retentionDays: '31' };

test('only literal HTTPS addresses and valid host settings can enter an installation command', () => {
  const invalid = (options: Partial<typeof addresses>) =>
    expect(() => installationCommand({ directory: work, fingerprint: 'A'.repeat(40), ...addresses, ...options }));
  for (const from of ['http://example.org', "https://example.org/'id'", 'https://example.org/$(id)', 'https://user@example.org', 'https://example.org/?token=a']) {
    invalid({ from }).toThrow('--from');
  }
  for (const relay of ['https://relay.example/', 'https://relay.example:443', 'https://relay.example:65536', 'https://relay.example/a']) {
    invalid({ relay }).toThrow('--relay');
  }
  for (const retentionDays of ['', '0', '65536', '1; id']) invalid({ retentionDays }).toThrow('--retention-days');
});

// These tests only inspect files. They need neither a user namespace nor Ubuntu.
const distributionTests = describe.skipIf(process.platform !== 'linux' ||
  ['dpkg-deb', 'gpg', 'gpgv', 'readelf'].some((tool) => !Bun.which(tool)));
distributionTests('distribution', () => {
  const packages = (options: [object, object] = [{}, {}]) => ['arm64', 'amd64'].map((architecture, index) => build({ architecture, ...options[index] }));
  const prepared = () => {
    const directory = mkdtempSync(join(work, 'distribution-'));
    return { directory, ...prepareDistribution({ packages: packages(), output: directory }) };
  };

  test('it needs both architectures, from the same commit and version, with their notices', () => {
    const output = join(work, 'refused');
    const refused = (list: string[]) => expect(() => prepareDistribution({ packages: list, output }));
    refused(packages().slice(1)).toThrow('for each architecture');
    refused([build(), build()]).toThrow('for each architecture');
    refused(packages([{}, { version: '1.2.4' }])).toThrow('different versions');
    refused(packages([{}, { revision: 'b'.repeat(40) }])).toThrow('different revisions');
    refused(packages([{}, { revision: `${'a'.repeat(40)} with local changes` }])).toThrow('not built from a commit');
    refused(packages([{}, { notices: { thirdParty: '', rust: 'x' } }])).toThrow('does not contain third-party-licenses.txt');
    expect(() => readdirSync(output)).toThrow();
    expect(() => prepareDistribution({ packages: packages(), output: prepared().directory })).toThrow('is not empty');
  });

  test('a package from another builder must contain a portable binary for the declared architecture', () => {
    const [arm, x86] = packages();
    const root = mkdtempSync(join(work, 'received-'));
    command('dpkg-deb', ['--raw-extract', arm, root]);
    const output = join(root, 'distribution');
    const replace = (binary: string) => {
      copyFileSync(binary, join(root, 'usr/lib/macro-server/macro-server'));
      command('dpkg-deb', ['--root-owner-group', '--build', root, arm]);
      return () => prepareDistribution({ packages: [arm, x86], output });
    };
    expect(replace(program('arm64', '/build/.cargo/registry/src/example/parser.c'))).toThrow('local build path');
    expect(replace(program('amd64'))).toThrow('binary architecture');
    expect(replace(program('arm64', '', Buffer.alloc(0)))).toThrow('Missing Argentic command helper');
    expect(() => readdirSync(output)).toThrow();
  });

  test('the copyable command verifies the installer before sudo and passes the announced settings unchanged', () => {
    const { directory, toSign } = prepared();
    const { fingerprint } = trustedKey();
    signDistribution(directory, toSign);
    const generate = (key: string) => command(process.execPath, [
      join(import.meta.dir, 'distribution.mjs'), 'command', '--from', addresses.from, '--fingerprint', key,
      '--relay', addresses.relay, '--retention-days', addresses.retentionDays, directory,
    ]);
    expect(() => generate('A'.repeat(40))).toThrow('valid signature');
    const script = generate(fingerprint);
    const run = (source: string) => spawnSync('sh', ['-c', `
      curl() { echo "$@"; cp "$source" install.sh; }
      sudo() { echo "sudo $*"; }
      ${script}
    `], { encoding: 'utf8', env: { source: join(directory, source) } });
    const good = run('install.sh');
    expect(good.status).toBe(0);
    expect(good.stdout).toContain(`--proto =https --tlsv1.2 -fsSL -o install.sh ${addresses.from}install.sh`);
    expect(good.stdout).toContain('Data retention after space removal: 31 day');
    const digest = command('sha256sum', ['SHA256SUMS'], directory).split(' ')[0];
    expect(good.stdout).toContain(`sudo sh install.sh --from https://downloads.example/releases/1.2.3 --fingerprint ${fingerprint} --manifest-sha256 ${digest} --relay ${addresses.relay} --retention-days 31`);
    const bad = run('SHA256SUMS');
    expect(bad.status).not.toBe(0);
    expect(bad.stdout).not.toContain('sudo');
  });

  test('fresh source checks require a commit integrated into main', () => {
    const origin = mkdtempSync(join(work, 'origin-'));
    const git = (...args: string[]) => command('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], origin);
    git('init', '-b', 'main');
    git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'base');
    const base = git('rev-parse', 'HEAD').trim();
    git('switch', '-c', 'unmerged');
    git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'unmerged');
    const branch = git('rev-parse', 'HEAD').trim();
    const env = { PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: '1' };
    const clone = join(work, 'clone');
    checkout(origin, base, clone, env);
    expect(command('git', ['rev-parse', 'HEAD'], clone).trim()).toBe(base);
    expect(() => checkout(origin, branch, join(work, 'unmerged'), env)).toThrow('not integrated');
    expect(() => checkout(origin, '0'.repeat(40), join(work, 'missing'), env)).toThrow('unavailable');
  });

  test('the locked Git sources must agree with every Argentic workspace dependency', () => {
    const manifest = readFileSync(join(import.meta.dir, '../../src-tauri/Cargo.toml'), 'utf8');
    const lock = readFileSync(join(import.meta.dir, '../../src-tauri/Cargo.lock'), 'utf8');
    const revision = argenticRevision(manifest, lock);
    expect(() => argenticRevision(manifest.replace(revision, 'b'.repeat(40)), lock)).toThrow('Inconsistent');
    expect(() => argenticRevision(manifest, lock.replace(`#${revision}`, `#${'c'.repeat(40)}`))).toThrow('Inconsistent');
    expect(() => sourceEvidence(join(import.meta.dir, '../..'), 'a'.repeat(40), () => {
      throw new Error('unavailable revision');
    })).toThrow('unavailable revision');
  });

  test('offline handoff pins the reviewed inputs, file URLs, licenses and exact command', () => {
    const { directory, toSign } = prepared();
    const { fingerprint } = trustedKey();

    const record = join(work, 'candidate.json');
    const digest = command('sha256sum', ['SHA256SUMS'], directory).split(' ')[0];
    const settings = {
      record, version: '1.2.3', revision: 'a'.repeat(40), 'manifest-sha256': digest,
      channel: 'https://trust.example', downloads: 'https://downloads.example',
      relay: addresses.relay, 'retention-days': '31', 'test-fingerprint': fingerprint,
    };
    const run = (action: string, changes: Record<string, string | undefined> = {}, extra: string[] = []) =>
      command(process.execPath, [join(import.meta.dir, 'release.mjs'), action, directory,
        ...Object.entries({ ...settings, ...changes }).flatMap(([key, value]) => value === undefined ? [] : [`--${key}`, value]), ...extra]);
    const root = mkdtempSync(join(work, 'sources-'));
    for (const file of ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'LICENSE', 'dev/macro-server/install.sh']) {
      const target = join(root, file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(import.meta.dir, '../..', file), target);
    }
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: settings.version }));
    const evidence = sourceEvidence(root, settings.revision, () => {}, () => ({
      thirdParty: 'Synthetic notices\n', rust: '<p>Synthetic</p>\n',
    }));
    const sources = join(work, 'sources.json');
    const save = (data: object) => {
      writeFileSync(sources, JSON.stringify(data));
      return command('sha256sum', [sources]).split(' ')[0];
    };
    const host = `qa-${fingerprint.toLowerCase()}.org`;
    const candidate = {
      record: join(work, 'offline-candidate.json'), 'test-fingerprint': undefined, 'official-fingerprint': fingerprint,
      channel: `https://trust.${host}`, downloads: `https://downloads.${host}`, relay: `https://relay.${host}`,
      sources, 'sources-sha256': save(evidence),
    };
    const before = (changes: Record<string, string | undefined>) => run('before-signing', { ...candidate, ...changes, record: undefined });
    expect(before({})).toContain(digest);
    expect(run('before-signing', { record: undefined })).toContain('TEST ONLY');
    expect(() => before({ 'retention-days': '0' })).toThrow('--retention-days');
    expect(() => run('before-signing', { record: undefined, sources })).toThrow('official releases only');
    expect(() => before({ sources: undefined })).toThrow('require --sources');
    expect(() => before({ 'sources-sha256': '0'.repeat(64) })).toThrow('evidence digest');
    expect(() => before({ 'sources-sha256': save({ ...evidence, installer: '0'.repeat(64) }) })).toThrow('differs from the release');
    const wrong = structuredClone(evidence);
    wrong.licenses.arm64.copyright = '0'.repeat(64);
    expect(() => before({ 'sources-sha256': save(wrong) })).toThrow('arm64 copyright');
    save(evidence);
    signDistribution(directory, toSign);
    expect(() => before({})).toThrow('exactly');
    expect(run('prepare')).toContain('TEST ONLY');
    expect(run('check')).toContain('record verified');
    expect(() => run('prepare')).toThrow('EEXIST');
    const original = readFileSync(record, 'utf8');
    const data = JSON.parse(original);
    expect(data.purpose).toBe('test-only');
    expect(data.published).toBe(false);
    expect(data.files).toEqual(readdirSync(directory).sort().map((name) => ({
      name, url: `${settings.downloads}/1.2.3/${name}`, sha256: command('sha256sum', [name], directory).split(' ')[0],
    })));
    expect(data.packages.map((pkg: { architecture: string }) => pkg.architecture)).toEqual(['amd64', 'arm64']);
    for (const pkg of data.packages) {
      expect(Object.keys(pkg.licenses)).toEqual(['copyright', 'third-party-licenses.txt', 'rust-standard-library.html']);
      expect(pkg.licenses['third-party-licenses.txt']).toBe(new Bun.CryptoHasher('sha256').update('Synthetic notices\n').digest('hex'));
    }
    expect(data.command).toBe(installationCommand({ ...addresses, from: data.from, directory, fingerprint }));
    expect(data.command).toContain(`--manifest-sha256 '${digest}'`);

    expect(() => run('prepare', { ...candidate, sources: undefined })).toThrow('require --sources');
    expect(run('prepare', candidate)).toContain('Official candidate');
    expect(run('check', candidate)).toContain('Nothing published');
    expect(JSON.parse(readFileSync(candidate.record, 'utf8'))).toMatchObject({
      sources: { sha256: candidate['sources-sha256'], argenticCommit: evidence.argenticCommit },
      purpose: 'official-candidate', published: false, fingerprint, from: candidate.downloads + '/1.2.3',
    });
    expect(() => run('check', { ...candidate, record })).toThrow('record differs');
    expect(() => run('check', { record: candidate.record })).toThrow('record differs');
    expect(readFileSync(record, 'utf8')).toBe(original);

    const refused = (changes: Record<string, string | undefined>) => expect(() => run('check', changes));
    refused({ 'test-fingerprint': undefined }).toThrow('exactly one');
    refused({ 'official-fingerprint': fingerprint }).toThrow('exactly one');
    refused({ 'test-fingerprint': undefined, 'official-fingerprint': fingerprint }).toThrow('public DNS');
    refused({ 'test-fingerprint': 'B'.repeat(40) }).toThrow('valid signature');
    refused({ channel: settings.downloads + ':8443' }).toThrow('different host');
    refused({ downloads: settings.downloads + '/latest' }).toThrow('--downloads');
    refused({ relay: 'https://127.0.0.2' }).toThrow('test origin');
    refused({ version: '1.2.4' }).toThrow('expected version');
    refused({ revision: 'b'.repeat(40) }).toThrow('expected version');
    refused({ 'manifest-sha256': 'c'.repeat(64) }).toThrow('expected version');
    refused({ 'retention-days': '0' }).toThrow('--retention-days');
    refused({ record: join(directory, 'release.json') }).toThrow('outside');
    expect(() => run('check', {}, ['--version', settings.version])).toThrow('Repeated option');
    for (const change of [{ downloads: 'https://mirror.test' }, { relay: 'https://other.test' },
      { channel: 'https://trust.test' }, { 'retention-days': '32' }]) {
      refused(change).toThrow('record differs');
    }
    for (const edit of ['test-only', 'install.sh', 'sudo sh', digest, 'third-party-licenses.txt']) {
      writeFileSync(record, original.replace(edit, 'changed'));
      refused({}).toThrow('record differs');
    }
    writeFileSync(record, original);
    writeFileSync(join(directory, 'SHA256SUMS'), 'wrong\n');
    refused({}).toThrow('does not match the files');
  });

  test('rotation requires one public primary key and regular files', () => {
    const { directory, toSign } = prepared();
    const old = trustedKey();
    const next = signingKey('Macro Server rotation test');
    signDistribution(directory, toSign, next);
    const check = () => checkDistribution({ directory, fingerprint: next.fingerprint });
    expect(check().version).toBe('1.2.3');
    expect(() => checkDistribution({ directory, fingerprint: old.fingerprint })).toThrow('valid signature');
    const ring = join(directory, 'macro-server.gpg');
    writeFileSync(ring, readFileSync(old.keyring()), { flag: 'a' });
    expect(check).toThrow('exactly one public key');
    rmSync(ring);
    symlinkSync(next.keyring(), ring);
    expect(check).toThrow('regular file');
  });

  test('only a complete directory signed by the announced key passes', () => {
    const { directory, version, toSign } = prepared();
    expect(version).toBe('1.2.3');
    expect(toSign).toEqual(['SHA256SUMS', 'macro-server_1.2.3_amd64.deb', 'macro-server_1.2.3_arm64.deb']);
    const { fingerprint } = trustedKey();
    const check = () => checkDistribution({ directory, fingerprint });
    expect(check).toThrow('must contain exactly');
    signDistribution(directory, toSign);
    expect(check()).toEqual({ version: '1.2.3', revision: 'a'.repeat(40) });
    command('sha256sum', ['--check', '--strict', '--status', 'SHA256SUMS'], directory);

    expect(() => checkDistribution({ directory, fingerprint: 'A'.repeat(40) })).toThrow('valid signature');
    const signature = join(directory, `${toSign[1]}.sig`);
    const genuine = readFileSync(signature);
    copyFileSync(signingKey('Macro Server distribution other').sign(join(directory, toSign[1])), signature);
    rmSync(join(directory, readdirSync(directory).find((name) => /\.[0-9A-F]{40}\.sig$/.test(name))!));
    expect(check).toThrow('valid signature');
    writeFileSync(signature, genuine);

    const installer = join(directory, 'install.sh');
    writeFileSync(installer, `${readFileSync(installer, 'utf8')}\n`);
    expect(check).toThrow('does not match the files');
    copyFileSync(join(import.meta.dir, 'install.sh'), installer);
    writeFileSync(join(directory, 'macro-server.gpg'), gpgSecretKey(fingerprint));
    expect(check).toThrow('contains a private key');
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
      '-rw-r--r-- ./usr/share/doc/macro-server/rust-standard-library.html',
      '-rw-r--r-- ./usr/share/doc/macro-server/third-party-licenses.txt',
    ]);
    const root = join(work, 'content');
    command('dpkg-deb', ['--extract', deb, root]);
    const copyright = readFileSync(join(root, 'usr/share/doc/macro-server/copyright'), 'utf8');
    expect(copyright).toContain(`\nRevision: ${'a'.repeat(40)}\n`);
    expect(copyright).toEndWith(readFileSync(join(import.meta.dir, '../../LICENSE'), 'utf8'));
  });

  test('a program that must not be distributed is refused', () => {
    expect(() => inspectBinary(program('arm64', 'foreign read accepted'))).toThrow('reference simulation');
    expect(() => inspectBinary(program('arm64', '/build/.cargo/git/checkouts/example/lib.rs'))).toThrow('local build path');
    expect(inspectBinary(program('arm64', '/cargo/registry/src/example/parser.c')).architecture).toBe('arm64');
    const script = join(work, 'script');
    writeFileSync(script, '#!/bin/sh\n'.padEnd(100));
    expect(() => inspectBinary(script)).toThrow('64-bit Linux binary');
    // A real program of the machine with a library outside the allowed list.
    expect(() => inspectBinary('/usr/bin/gpg')).toThrow('Unexpected libraries');
  });

  test('a server missing the command helper of its architecture cannot be packaged', () => {
    const helper = commandHelper('amd64');
    const missing = program('amd64', 'Landlock is required but unavailable', Buffer.alloc(0));
    expect(() => build({ binary: missing })).toThrow('Missing Argentic command helper for amd64');
    expect(() => inspectBinary(program('arm64', '', helper))).toThrow('Missing Argentic command helper for arm64');
    expect(() => inspectBinary(program('amd64', '', helper.subarray(0, -1)))).toThrow('Missing Argentic command helper');
    helper.writeUInt16LE(3, 16); // ET_DYN
    expect(inspectBinary(program('amd64', '', helper)).architecture).toBe('amd64');
  });

  test('the dependencies follow the libraries of the program', () => {
    const binary = join(work, 'openssl-with-helper');
    writeFileSync(binary, Buffer.concat([readFileSync('/usr/bin/openssl'), commandHelper(debianArchitecture)]));
    const { architecture, libraryPackages } = inspectBinary(binary);
    expect(architecture).toBe(debianArchitecture);
    expect(libraryPackages).toEqual(['libc6 (>= 2.39)', 'libssl3t64 (>= 3.0.13)']);
    const deb = build({ binary });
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

supported('installation from a distribution', () => {
  const config = 'etc/macro-server/host.json';
  const settings = ['--relay', 'https://relay.example', '--retention-days', '30'];
  const written = { v: 1, relayOrigin: 'https://relay.example', retentionDays: 30 };

  /** A new machine without a configuration, and a signed directory that it can read. */
  function machine({ version = '1.2.3', key = trustedKey() } = {}) {
    const sandbox = newSandbox();
    rmSync(join(sandbox.path, 'etc/macro-server'), { recursive: true });
    const offer = (offered: string, signer = key) => {
      const directory = join(sandbox.path, 'input/dist');
      rmSync(directory, { recursive: true, force: true });
      const { toSign } = prepareDistribution({ packages: ['arm64', 'amd64'].map((architecture) => build({ architecture, version: offered })), output: directory });
      signDistribution(directory, toSign, signer);
    };
    offer(version);
    const run = (...options: string[]) => sandbox.run(['sh', '/input/install.sh', '--from', '/input/dist', ...options]);
    return { sandbox, offer, run, pinned: ['--fingerprint', trustedKey().fingerprint] };
  }

  test('the selected release pins both the list and the package, even when another release has the same signer', () => {
    const { sandbox, offer, run, pinned } = machine();
    const directory = join(sandbox.path, 'input/dist');
    const digest = command('sha256sum', ['SHA256SUMS'], directory).split(' ')[0];
    const release = ['--manifest-sha256', digest];
    for (const invalid of [['--manifest-sha256', 'short'], [...release, ...release]]) {
      expect(run(...pinned, ...invalid, ...settings).status).toBe(64);
    }

    const manifest = sandbox.read('input/dist/SHA256SUMS');
    offer('1.2.2');
    const attempt = () => run(...pinned, ...release, ...settings);
    expect(attempt()).toMatchObject({ status: 1, output: expect.stringContaining('SHA256SUMS does not match') });
    sandbox.write('input/dist/SHA256SUMS', manifest);
    const file = (version: string) => join(directory, `macro-server_${version}_${debianArchitecture}.deb`);
    for (const suffix of ['', '.sig']) renameSync(file('1.2.2') + suffix, file('1.2.3') + suffix);
    expect(attempt()).toMatchObject({ status: 1, output: expect.stringContaining('.deb does not match') });
    expectNothingInstalled(sandbox);
    expect(sandbox.exists(config)).toBe(false);
  });

  test('one command installs, configures and shows the association link, then updates', () => {
    const { sandbox, offer, run, pinned } = machine();
    sandbox.startStatus(78);
    sandbox.write('run/test/on-associate', "echo 'https://relay.example/#association_id=synthetic'; echo 0 >/run/test/start-status; exit 0\n");
    const digest = command('sha256sum', ['SHA256SUMS'], join(sandbox.path, 'input/dist')).split(' ')[0];
    const result = run(...pinned, '--manifest-sha256', digest, ...settings);
    expect(result.status).toBe(0);
    expect(result.output).toContain('https://relay.example/#association_id=synthetic');
    expect(result.output).toContain('Package matches the selected release.');
    expect(JSON.parse(sandbox.read(config))).toEqual(written);
    expect(statSync(join(sandbox.path, config)).mode & 0o777).toBe(0o644);
    expect(statSync(join(sandbox.path, 'etc/macro-server')).mode & 0o777).toBe(0o755);
    expect(readdirSync(join(sandbox.path, 'etc/macro-server'))).toEqual(['host.json']);
    expect(readdirSync(join(sandbox.path, 'var/tmp'))).toEqual([]);

    // The same command, then without the settings: no other link, and no other space.
    const id = spaceId(sandbox);
    // The operator may have enabled in-place restoration since installation.
    const content = JSON.stringify({ ...written, replacementPublicKey: Buffer.alloc(32, 7).toString('base64url') });
    sandbox.write(config, content);
    for (const [version, options] of [['1.2.4', settings], ['1.2.5', []]] as const) {
      offer(version);
      expect(run(...pinned, ...options)).toMatchObject({ status: 0, output: expect.not.stringContaining('association_id') });
      expect(sandbox.read('var/lib/dpkg/status')).toContain(`\nVersion: ${version}\n`);
      expect(sandbox.read(config)).toBe(content);
      expect(spaceId(sandbox)).toBe(id);
    }
  });

  test('a key delivered with the package is only trusted if it is the announced one', () => {
    const { sandbox, run, pinned } = machine({ key: signingKey('Macro Server replaced') });
    const result = run(...pinned, ...settings);
    expect(result).toMatchObject({ status: 1, output: expect.stringContaining('not by the expected key') });
    expectNothingInstalled(sandbox);
    expect(sandbox.exists('etc/macro-server')).toBe(false);
    // The keyring of the administrator replaces the delivered one.
    copyFileSync(trustedKey().keyring(), join(sandbox.path, 'input/key.gpg'));
    expect(run('--keyring', '/input/key.gpg', ...settings).output).toContain('signature is invalid');
    expectNothingInstalled(sandbox);
    // As gpg prints a fingerprint.
    const genuine = machine();
    const spaced = trustedKey().fingerprint.toLowerCase().replace(/(.{4})/g, '$1 ');
    expect(genuine.run('--fingerprint', spaced, ...settings).status).toBe(69);
  });

  test('a subkey signs for its primary key, but a foreign subkey added to that key does not', () => {
    const parts = (name: string) => {
      gpg('--quick-generate-key', name, 'ed25519', 'cert', '1d');
      const primary = gpg('--with-colons', '--list-keys', `=${name}`).match(/^fpr:+([0-9A-F]+):/m)![1];
      gpg('--quick-add-key', primary, 'ed25519', 'sign', '1d');
      const subkey = [...gpg('--with-colons', '--list-keys', primary).matchAll(/^fpr:+([0-9A-F]+):/gm)][1][1];
      const directory = mkdtempSync(join(work, 'parts-'));
      const keyring = join(directory, 'key.gpg');
      gpg('--output', keyring, '--export', primary);
      command('gpgsplit', ['key.gpg'], directory);
      const packets = readdirSync(directory).filter((file) => file !== 'key.gpg').sort().map((file) => readFileSync(join(directory, file)));
      // Primary key, user, its signature, subkey, its certification.
      expect(packets).toHaveLength(5);
      return { primary, keyring, packets, key: { fingerprint: primary, keyring: () => keyring, sign: (path: string) => {
        const signature = `${path}.sub`;
        gpg('--local-user', `${subkey}!`, '--output', signature, '--detach-sign', path);
        return signature;
      } } };
    };
    const official = parts('Macro Server subkey');
    const { run } = machine({ key: official.key });
    expect(run('--fingerprint', official.primary, ...settings).status).toBe(69);

    const foreign = parts('Macro Server foreign subkey');
    const grafted = join(work, 'grafted.gpg');
    for (const certification of [foreign.packets[4], official.packets[4]]) {
      writeFileSync(grafted, Buffer.concat([...official.packets.slice(0, 3), foreign.packets[3], certification]));
      const victim = machine({ key: { ...foreign.key, keyring: () => grafted } });
      expect(victim.run('--fingerprint', official.primary)).toMatchObject({ status: 1, output: expect.stringContaining('signature is invalid') });
      expectNothingInstalled(victim.sandbox);
    }
  });

  test('a list without exactly one package for this machine is refused', () => {
    const { sandbox, run, pinned } = machine();
    const list = sandbox.read('input/dist/SHA256SUMS');
    const line = list.split('\n').find((entry) => entry.includes(debianArchitecture))!;
    for (const content of ['', list.replace(line, ''), `${list}${line}\n`, list.replace(line, line.replace('macro-server_', '../macro-server_'))]) {
      sandbox.write('input/dist/SHA256SUMS', content);
      expect(run(...pinned)).toMatchObject({ status: 1, output: expect.stringContaining('exactly one package') });
    }
    rmSync(join(sandbox.path, 'input/dist/SHA256SUMS'));
    expect(run(...pinned)).toMatchObject({ status: 1, output: expect.stringContaining('SHA256SUMS cannot be read') });
    expectNothingInstalled(sandbox);
  });

  test('existing settings are never replaced', () => {
    for (const content of ['{"v":1,"relayOrigin":"https://other.example","retentionDays":30}\n', '{"v":1,"relayOrigin":"https://relay.example","retentionDays":31}\n', '{']) {
      const { sandbox, run, pinned } = machine();
      mkdirSync(join(sandbox.path, 'etc/macro-server'));
      sandbox.write(config, content);
      expect(run(...pinned, ...settings)).toMatchObject({ status: 1, output: expect.stringContaining('exists with other settings') });
      expect(sandbox.read(config)).toBe(content);
      expectNothingInstalled(sandbox);
    }
  });

  test('a failed installation writes no configuration', () => {
    const { sandbox, run, pinned } = machine();
    sandbox.write('etc/apt/apt.conf.d/fail', 'DPkg::Pre-Invoke {"exit 1";};\n');
    expect(run(...pinned, ...settings).status).toBe(100);
    expect(sandbox.exists('etc/macro-server')).toBe(false);
  });

  test('unclear sources and invalid settings are refused as wrong options', () => {
    const { sandbox, run, pinned } = machine();
    const start = (...options: string[]) => sandbox.run(['sh', '/input/install.sh', ...options]);
    for (const result of [
      run(), run(...pinned, '--package', '/input/dist/x.deb'), run('--fingerprint', trustedKey().fingerprint.slice(8)),
      start('--from', 'http://download.example', ...pinned), start('--from', 'https://download.example/a b', ...pinned),
      start('--package', 'a', '--signature', 'b', ...pinned),
      run(...pinned, '--relay', 'https://relay.example'), run(...pinned, '--retention-days', '30'),
      ...['0', '030', '65536', '1.5', '-1', '30\n31'].map((days) => run(...pinned, '--relay', 'https://relay.example', '--retention-days', days)),
      ...['http://relay.example', 'https://relay.example/', 'https://Relay.example', 'https://relay.example:443', 'https://relay.example:65536', 'https://relay.example:080',
        'https://-relay.example', 'https://relay..example', 'https://user@relay.example', 'https://relay.example","x":"', `https://${'a.'.repeat(127)}a`, 'https://relay.example\nhttps://other.example']
        .map((relay) => run(...pinned, '--relay', relay, '--retention-days', '30')),
    ]) expect(result).toMatchObject({ status: 64, output: expect.stringContaining('usage:') });
    expectNothingInstalled(sandbox);
    expect(run(...pinned, '--relay', 'https://relay-1.example:8443', '--retention-days', '65535').status).toBe(69);
    expect(JSON.parse(sandbox.read(config))).toEqual({ v: 1, relayOrigin: 'https://relay-1.example:8443', retentionDays: 65535 });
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
    // Once by install.sh, once by the package itself.
    const list = 'systemctl list-units --plain --no-legend --state=active,activating,reloading,deactivating macro-server@*.service macro-server-host.service macro-server-host.socket';
    expect(sandbox.calls('systemctl')).toEqual([
      list, list,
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

  test('a working host is started, then enabled, without another association', () => {
    const sandbox = newSandbox();
    sandbox.startStatus(0);
    const result = install(sandbox, build());
    expect(result.status).toBe(0);
    expect(sandbox.calls('systemd-run')).toEqual([]);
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
    sandbox.startStatus(74);
    const result = install(sandbox, build());
    expect(result.status).toBe(1);
    expect(result.output).toContain('did not start');
    expect(sandbox.calls('systemctl enable')).toEqual([]);
    expect(sandbox.calls('systemd-run')).toEqual([]);
  });

  const link = 'https://relay.example/#association_id=synthetic';
  // As the host, which starts the unit before the command ends.
  const confirmed = `echo '${link}'; echo 0 >/run/test/start-status; exit 0\n`;

  test('a space that waits for its association gets a link under its own account, then starts', () => {
    const sandbox = newSandbox();
    sandbox.startStatus(78);
    sandbox.write('run/test/on-associate', confirmed);
    const result = install(sandbox, build());
    expect(result).toMatchObject({ status: 0, output: expect.stringContaining(link) });
    const id = spaceId(sandbox);
    const root = `/var/lib/macro-server/spaces/${id}`;
    const [call, ...others] = sandbox.calls('systemd-run');
    expect(others).toEqual([]);
    for (const option of [
      '--pipe --wait --collect', `--unit=macro-server-associate-${id}.service`, `User=ms-${id} -p Group=ms-${id} `,
      `LoadCredentialEncrypted=space-kek:/var/lib/macro-server/keys/${id}.cred `, `ReadWritePaths=${root} `,
      'NoNewPrivileges=yes', 'CapabilityBoundingSet= ', 'ProtectSystem=strict',
      `/usr/lib/macro-server/macro-server associate --space-id ${id} --root ${root}`,
    ]) expect(call).toContain(option);
    // The host starts the unit again, so its former refusal must not count.
    const calls = sandbox.calls('system');
    expect(calls[calls.indexOf(call) - 1]).toBe(`systemctl reset-failed macro-server@${id}.service`);
    expect(calls.slice(calls.indexOf(call) + 1)).toEqual([
      `systemctl is-active --quiet macro-server@${id}.service`, `systemctl enable ${hostUnits}`,
    ]);
    expect(sandbox.calls().join()).not.toContain(link);
    // Nothing is asked again once the space runs.
    expect(setup(sandbox, 'start').status).toBe(0);
    expect(sandbox.calls('systemd-run')).toHaveLength(1);
  });

  test('an associated unit that was stopped is started again by the running host, without a new link', () => {
    for (const status of [0, 143]) {
      const sandbox = newSandbox();
      install(sandbox, build());
      const id = spaceId(sandbox);
      const policy = JSON.parse(sandbox.read(`var/lib/macro-server/policy/${id}.json`));
      const path = join(sandbox.path, `var/lib/macro-server/policy/${id}.json`);
      // In place, so that the recorded owner of the file is kept.
      writeFileSync(path, JSON.stringify({ ...policy, revision: 2, account: { relayOrigin: 'https://relay.example', accountId: 'account-owner' }, admission: 'open', reason: null }));
      sandbox.startStatus(status);
      sandbox.write('run/test/host-running', '');
      sandbox.write('run/test/stopped', '');
      // The command finds the recorded instance and shows nothing.
      sandbox.write('run/test/on-associate', 'rm /run/test/stopped; echo 0 >/run/test/start-status; exit 0\n');
      sandbox.write('run/test/calls', '');
      const result = setup(sandbox, 'start');
      expect(result.status).toBe(0);
      expect(result.output).not.toMatch(/https?:/);
      expect(sandbox.calls('systemd-run')).toHaveLength(1);
      // Neither the host nor its other spaces are interrupted, and only it starts this one.
      expect(sandbox.calls('systemctl').filter((call) => /(stop|disable|restart) macro-server-host/.test(call))).toEqual([]);
      expect(sandbox.calls('systemctl start')).toEqual(['systemctl start macro-server-host.service']);
    }
  });

  test('a suspended or withdrawn space is never started again by setup', () => {
    for (const reason of ['suspended', 'retired']) {
      const sandbox = newSandbox();
      install(sandbox, build());
      const path = join(sandbox.path, `var/lib/macro-server/policy/${spaceId(sandbox)}.json`);
      writeFileSync(path, readFileSync(path, 'utf8').replace('associationRequired', reason));
      sandbox.startStatus(78);
      sandbox.write('run/test/host-running', '');
      expect(setup(sandbox, 'start').status).toBe(1);
      expect(sandbox.calls('systemd-run')).toEqual([]);
    }
  });

  test('an association without a result leaves nothing started and can be tried again', () => {
    for (const [code, status, message] of [
      [75, 75, 'For a new link, run: sudo macro-server-setup start'], [78, 1, 'the association did not finish'],
      [74, 1, 'the association did not finish'], [69, 69, 'cannot serve a space yet'],
    ] as const) {
      const sandbox = newSandbox();
      sandbox.startStatus(78);
      sandbox.write('run/test/on-associate', `exit ${code}\n`);
      const result = install(sandbox, build());
      expect(result).toMatchObject({ status, output: expect.stringContaining(message) });
      expect(sandbox.calls('systemctl')).toContain(`systemctl stop ${hostUnits}`);
      expect(wanted(sandbox)).toEqual([]);
      const id = spaceId(sandbox);
      sandbox.write('run/test/on-associate', confirmed);
      expect(setup(sandbox, 'start')).toMatchObject({ status: 0, output: expect.stringContaining(link) });
      expect(spaceId(sandbox)).toBe(id);
    }
  });

  test('a signal stops the association through systemd and keeps its real result', () => {
    // The command ends only once systemd stops it, unlike a command that a signal kills.
    const interrupted = (end: string) => `
kill -\${SIGNAL:=$(cat /run/test/signal)} $PPID
for _ in $(seq 100); do grep -q "^stopped" /run/test/calls && break; sleep 0.05; done
grep -c '^systemctl stop macro-server-associate-' /run/test/calls
${end}`;
    for (const signal of ['INT', 'TERM', 'HUP']) {
      for (const [end, status] of [['exit 75\n', 75], [confirmed, 0]] as const) {
        const sandbox = newSandbox();
        install(sandbox, build());
        sandbox.startStatus(78);
        sandbox.write('run/test/signal', signal);
        sandbox.write('run/test/on-associate', interrupted(end));
        // The first stop only looks for a former attempt.
        const stub = sandbox.read('usr/bin/systemctl');
        sandbox.write('usr/bin/systemctl', stub.replace('\necho', `
if [ "$1" = stop ] && [ "\${2#macro-server-associate-}" != "$2" ] && grep -q '^systemd-run' /run/test/calls; then echo stopped >>/run/test/calls; fi
echo`), 0o755);
        sandbox.write('run/test/calls', '');
        const result = setup(sandbox, 'start');
        expect({ signal, status: result.status, output: result.output }).toEqual({ signal, status, output: expect.stringMatching(/^2$/m) });
      }
    }
  });

  describe('recovering the access of the owner', () => {
    const code = 'macro-device-1:synthetic';
    /** Installed space that runs. The commands of the server are replaced. */
    function associated({ check = 0, authorize = 0 } = {}) {
      const sandbox = newSandbox();
      install(sandbox, build());
      const id = spaceId(sandbox);
      const path = join(sandbox.path, `var/lib/macro-server/policy/${id}.json`);
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), revision: 2, account: { relayOrigin: 'https://relay.example', accountId: 'account-owner' }, admission: 'open', reason: null }));
      sandbox.startStatus(0);
      sandbox.write('run/test/host-running', '');
      sandbox.write('run/test/on-associate', `
case "$*" in
  *" check-device "*) cat >/run/test/checked; [ ${check} = 0 ] && printf 'Portable\\n1234 5678\\n'; exit ${check} ;;
  *" authorize-device "*) cat >/run/test/authorized; [ ${authorize} = 0 ] && echo macro-access-1:answer; exit ${authorize} ;;
esac
rm -f /run/test/stopped; exit 0
`);
      const stub = sandbox.read('usr/bin/systemctl');
      sandbox.write('usr/bin/systemctl', stub.replace('\ncase $1 in\n  start)', `
[ "$1" != stop ] || touch /run/test/stopped
case $1 in
  start)`), 0o755);
      sandbox.write('run/test/calls', '');
      const recover = (input: string, ...options: string[]) => sandbox.run(['macro-server-setup', 'recover-access', ...options], { input });
      return { sandbox, id, recover, commands: () => sandbox.calls('systemd-run').map((call) => call.match(/macro-server ([a-z-]+) --space-id/)![1]) };
    }

    test('the code is checked before the service stops, then the host starts it again', () => {
      const { sandbox, id, recover, commands } = associated();
      const result = recover(`${code}\nyes\n`);
      expect(result.status).toBe(0);
      expect(result.output).toContain('Portable\n1234 5678');
      expect(result.output).toContain('macro-access-1:answer');
      expect(sandbox.read('run/test/checked')).toBe(`${code}\n`);
      expect(sandbox.read('run/test/authorized')).toBe(`${code}\n`);
      expect(commands()).toEqual(['check-device', 'authorize-device', 'associate']);
      const calls = sandbox.calls('system');
      const at = (text: string) => calls.findIndex((call) => call.includes(text));
      expect(at(' check-device ')).toBeLessThan(at(`systemctl stop macro-server@${id}`));
      expect(at(`systemctl stop macro-server@${id}`)).toBeLessThan(at(' authorize-device '));
      const [call] = sandbox.calls('systemd-run');
      for (const option of [`User=ms-${id} `, 'PrivateNetwork=yes', 'NoNewPrivileges=yes', 'ProtectSystem=strict']) expect(call).toContain(option);
      expect(call).not.toContain('--revoke-others');
      // Neither the code nor the answer reaches the journal or an argument.
      expect(sandbox.calls().join('\n')).not.toContain('macro-device-1');
      expect(sandbox.calls('logger')).toHaveLength(1);
      // Nothing is reinstalled and the host keeps running.
      expect(spaceId(sandbox)).toBe(id);
      expect(sandbox.calls('systemctl').filter((entry) => /(stop|disable|restart) macro-server-host/.test(entry))).toEqual([]);
    });

    test('a wrong code or a missing consent changes nothing and stops nothing', () => {
      for (const [options, input, expected] of [
        [{ check: 78 }, `${code}\nyes\n`, ['check-device']], [{}, `${code}\nno\n`, ['check-device']],
        [{}, `${code}\n`, ['check-device']], [{}, '', []],
      ] as const) {
        const { sandbox, recover, commands } = associated(options);
        expect(recover(input).status).toBe(1);
        expect(commands()).toEqual([...expected]);
        expect(sandbox.calls('systemctl')).toEqual([]);
      }
    });

    test('a refusal starts the service again, and only the named option revokes the other devices', () => {
      const refused = associated({ authorize: 78 });
      const result = refused.recover(`${code}\nyes\n`);
      expect(result).toMatchObject({ status: 1, output: expect.stringContaining('the access was not recorded') });
      expect(refused.commands()).toEqual(['check-device', 'authorize-device', 'associate']);
      expect(refused.sandbox.calls('logger')).toEqual([]);

      const others = associated();
      expect(others.recover(`${code}\nyes\n`, '--all').status).toBe(1);
      expect(others.commands()).toEqual([]);
      expect(others.recover(`${code}\nyes\n`, '--revoke-others').output).toContain('Every other device loses its access.');
      expect(others.sandbox.calls('systemd-run')[1]).toEndWith('--revoke-others');
    });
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

  test('an older version or an update of a space without its host is refused', () => {
    const sandbox = newSandbox();
    install(sandbox, build());
    const status = sandbox.read('var/lib/dpkg/status');
    expect(install(sandbox, build({ version: '1.2.2' })).status).not.toBe(0);
    // A space without its host: what should run again is unknown.
    sandbox.write('run/test/running', `macro-server@${spaceId(sandbox)}.service loaded active running x\n`);
    expect(install(sandbox, build({ version: '1.2.4' })).output).toContain('only a part of the host service');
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

supported('update of a running service', () => {
  const guest = 'k3v7q2mzt5xw4hbn6rjc2ydfap';
  const stopHost = `stop ${hostUnits}`;
  const startHost = 'start macro-server-host.service';
  const migrations = ['056_server_space', '058_server_schedules'].map((name) => readFileSync(join(import.meta.dir, `../../src-tauri/src/db/migrations/${name}.sql`), 'utf8'));
  const hostSchema = readFileSync(join(import.meta.dir, '../../docs/macro-server/spaces.md'), 'utf8').match(/```sql host\n([^]+?)```/)![1];
  const digest = '0'.repeat(64);
  const work = {
    run: "INSERT INTO server_runs VALUES ('system-1', 'deployment-1', 1, NULL, 1, NULL)",
    operation: `INSERT INTO server_operations VALUES ('operation-1', 'actor-1', 'launch', 'target-1', '${digest}', 'accepted', NULL, 1)`,
    departure: "INSERT INTO server_departures VALUES ('schedule-1', 1, 1, 'deployment-1', 1, 'account-1', 'instance-1', 'space-1', 'reserved', NULL, NULL)",
  };

  /** An associated owner and a suspended guest, both running and idle. */
  function running() {
    const sandbox = newSandbox();
    install(sandbox, build());
    const owner = spaceId(sandbox);
    const state = join(sandbox.path, 'var/lib/macro-server');
    renameSync(join(state, 'host/owner-space'), join(state, 'host/owner-imported'));
    const policy = (id: string, kind: string, reason: string | null) => `${JSON.stringify({
      v: 1, spaceId: id, revision: 7, kind, account: { relayOrigin: 'https://relay.example', accountId: `account-${kind}` },
      admission: reason ? 'closed' : 'open', reason,
    })}\n`;
    const policies = { [owner]: policy(owner, 'owner', null), [guest]: policy(guest, 'guest', 'suspended') };
    mkdirSync(join(state, 'spaces', guest, 'data'), { recursive: true });
    for (const [id, content] of Object.entries(policies)) {
      writeFileSync(join(state, 'policy', `${id}.json`), content);
      const db = new Database(join(state, 'spaces', id, 'data/macro.db'));
      db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
      for (const migration of migrations) db.exec(migration);
      db.exec(`INSERT INTO server_space (singleton, space_id) VALUES (1, '${id}')`);
      db.close();
    }
    const host = new Database(join(state, 'host/host.db'));
    host.exec(hostSchema);
    [owner, guest].forEach((id, index) => {
      const kind = index ? 'guest' : 'owner';
      host.exec(`INSERT INTO host_spaces (space_id, kind, uid, relay_origin, account_id, instance_id, created_at_ms)
        VALUES ('${id}', '${kind}', ${70000 + index}, 'https://relay.example', 'account-${kind}', 'instance-${kind}', 1)`);
      for (const step of ['associating', 'active', ...(index ? ['suspended'] : [])]) host.exec(`UPDATE host_spaces SET state = '${step}' WHERE space_id = '${id}'`);
    });
    host.close();
    sandbox.live(policies);
    sandbox.write('run/test/calls', '');
    const execute = (id: string, sql: string) => {
      const db = new Database(join(state, 'spaces', id, 'data/macro.db'));
      db.exec(`PRAGMA foreign_keys = OFF; ${sql}`);
      db.close();
    };
    return {
      sandbox, owner, execute, policies,
      version: () => sandbox.read('var/lib/dpkg/status').match(/Package: macro-server\n[^]*?\nVersion: (.+)/)![1],
      units: () => readdirSync(join(sandbox.path, 'run/test/live')).sort(),
      actions: () => sandbox.calls('systemctl').map((call) => call.replace('systemctl ', '')).filter((call) => /^(start|stop|enable|disable) /.test(call)),
      onDisk: () => Object.fromEntries(readdirSync(join(state, 'policy')).map((name) => [name.replace('.json', ''), readFileSync(join(state, 'policy', name), 'utf8')])),
      hostFiles: () => readdirSync(join(state, 'host')).sort(),
    };
  }
  type Running = ReturnType<typeof running>;
  const allUnits = ({ owner }: Running) => ['macro-server-host.service', 'macro-server-host.socket', ...[owner, guest].map((id) => `macro-server@${id}.service`)].sort();

  function expectUntouched(service: Running) {
    expect(service.version()).toBe('1.2.3');
    expect(service.actions()).toEqual([]);
    expect(service.units()).toEqual(allUnits(service));
    expect(service.onDisk()).toEqual(service.policies);
    expect(service.hostFiles()).toEqual(['host.db', 'owner-imported']);
  }

  function expectRunning(service: Running, version: string) {
    expect(service.version()).toBe(version);
    expect(service.units()).toEqual(allUnits(service));
    expect(service.onDisk()).toEqual(service.policies);
    expect(service.hostFiles()).toEqual(['host.db', 'owner-imported']);
    // Two starts of a space can only come from two owners of its start.
    expect(service.actions().filter((action) => action.startsWith('start macro-server@'))).toEqual([]);
    expect(service.actions().filter((action) => /^(enable|disable) /.test(action))).toEqual([]);
  }

  test('idle spaces stop after their host, and only the host starts them again', () => {
    const service = running();
    const result = install(service.sandbox, build({ version: '1.2.4' }));
    expect(result).toMatchObject({ status: 0, output: expect.stringContaining('was updated') });
    expectRunning(service, '1.2.4');
    expect(service.actions()[0]).toBe(stopHost);
    expect(service.actions().slice(1, 3).sort()).toEqual([service.owner, guest].map((id) => `stop macro-server@${id}.service`).sort());
    expect(service.actions().slice(3)).toEqual([startHost]);
    // Never opened by root.
    const reads = service.sandbox.calls('setpriv');
    expect(reads).toHaveLength(4);
    for (const read of reads) expect(read).toMatch(/--reuid ms-([a-z2-7]{26}) --regid ms-\1 --clear-groups --no-new-privs .*\/spaces\/\1\/data\/macro\.db$/);
  });

  test('work in progress, or that cannot be checked, is refused before any change', () => {
    for (const [sql, message] of [
      ...Object.values(work).map((sql) => [sql, 'has work in progress']),
      ['DROP TABLE server_departures', 'cannot be checked'],
      ['DELETE FROM server_space', 'cannot be checked'],
    ]) {
      const service = running();
      service.execute(guest, sql);
      const result = install(service.sandbox, build({ version: '1.2.4' }));
      expect(result.status).toBe(1);
      expect(result.output).toContain(message);
      expect(result.output).toContain('Nothing was installed');
      expectUntouched(service);
    }
  });

  test('a running space that the host would not start again is refused before any change', () => {
    for (const sql of [`UPDATE host_spaces SET state = 'retiring' WHERE space_id = '${guest}'`, 'DROP TABLE host_spaces']) {
      const service = running();
      const db = new Database(join(service.sandbox.path, 'var/lib/macro-server/host/host.db'));
      db.exec(sql);
      db.close();
      const result = install(service.sandbox, build({ version: '1.2.4' }));
      expect(result.status).toBe(1);
      expect(result.output).toMatch(/would not start it again|cannot be read/);
      expectUntouched(service);
    }
  });

  test('an older version, a missing configuration or a changing unit is refused before any change', () => {
    const older = running();
    expect(install(older.sandbox, build({ version: '1.2.2' })).status).not.toBe(0);
    expectUntouched(older);
    const unconfigured = running();
    rmSync(join(unconfigured.sandbox.path, 'etc/macro-server/host.json'));
    expect(install(unconfigured.sandbox, build({ version: '1.2.4' })).output).toContain('host.json is missing');
    expectUntouched(unconfigured);
    const changing = running();
    changing.sandbox.write(`run/test/live/macro-server@${guest}.service`, 'activating\n');
    expect(install(changing.sandbox, build({ version: '1.2.4' })).output).toContain('Try again later');
    expectUntouched(changing);
  });

  test('work that starts during the update stops it, and the spaces never stop', () => {
    const service = running();
    const { sandbox, owner } = service;
    // Admission took the writer lock while the policy was open. Keep the
    // transaction uncommitted until the installer has started its final probe.
    sandbox.write('run/test/on-host-stop', `python3 -I - <<'END' &
import pathlib, sqlite3, time
db = sqlite3.connect("/var/lib/macro-server/spaces/${owner}/data/macro.db")
db.execute("""${work.run}""")
pathlib.Path("/run/test/admitted").touch()
for _ in range(500):
    if pathlib.Path("/run/test/probing").exists(): break
    time.sleep(0.01)
time.sleep(0.5)
db.commit()
END
while ! test -e /run/test/admitted; do kill -0 "$!" || exit 1; sleep 0.01; done
`);
    // What the space reads during the last check. Without a policy, it would stop its work.
    const stub = sandbox.read('usr/bin/setpriv');
    sandbox.write('usr/bin/setpriv', stub.replace('\n', `
rm -rf /run/test/seen; cp -r /var/lib/macro-server/policy /run/test/seen
if [[ -e /run/test/admitted && "$*" == *"/spaces/${owner}/"* ]]; then touch /run/test/probing; fi
`), 0o755);
    const result = install(sandbox, build({ version: '1.2.4' }));
    expect(result.status).toBe(1);
    expect(result.output).toContain('has work in progress');
    expect(result.output).toContain('is running again with the same spaces');
    expect(service.actions()).toEqual([stopHost, startHost]);
    const seen = join(sandbox.path, 'run/test/seen');
    expect(readdirSync(seen).sort()).toEqual(Object.keys(service.policies).map((id) => `${id}.json`).sort());
    expect(JSON.parse(readFileSync(join(seen, `${owner}.json`), 'utf8'))).toEqual({
      ...JSON.parse(service.policies[owner]), revision: 8, admission: 'closed', reason: 'suspended',
    });
    expect(readFileSync(join(seen, `${guest}.json`), 'utf8')).toBe(service.policies[guest]);
    expectRunning(service, '1.2.3');
  });

  test('an update cut at any step is finished by the next one', () => {
    for (const step of [stopHost, 'stop macro-server@OWNER.service', `stop macro-server@${guest}.service`, startHost]) {
      const service = running();
      service.sandbox.write('run/test/kill-at', step.replace('OWNER', service.owner));
      const deb = build({ version: '1.2.4' });
      expect(install(service.sandbox, deb).status).not.toBe(0);
      expect(service.hostFiles()).toEqual(['host.db', 'owner-imported', 'upgrade']);
      expect(service.units()).not.toContain('macro-server-host.service');
      const result = install(service.sandbox, deb);
      expect(result).toMatchObject({ status: 0, output: expect.stringContaining('Finishing the interrupted update') });
      expectRunning(service, '1.2.4');
    }
  });

  test('when apt fails, the installed version runs again, unless it is incomplete', () => {
    const refused = running();
    refused.sandbox.write('etc/apt/apt.conf.d/fail', 'DPkg::Pre-Invoke {"exit 1";};\n');
    const result = install(refused.sandbox, build({ version: '1.2.4' }));
    expect(result.status).toBe(100);
    expect(result.output).toContain('is running again with the same spaces');
    expectRunning(refused, '1.2.3');

    const partial = running();
    partial.sandbox.write('run/test/fail-apparmor', '');
    const deb = build({ version: '1.2.4' });
    const failure = install(partial.sandbox, deb);
    expect(failure.status).toBe(100);
    expect(failure.output).toContain('only partly installed');
    expect(partial.units()).toEqual([]);
    rmSync(join(partial.sandbox.path, 'run/test/fail-apparmor'));
    expect(install(partial.sandbox, deb)).toMatchObject({ status: 0 });
    expectRunning(partial, '1.2.4');
  });

  test('an update during which dpkg itself is killed is finished by the next one', () => {
    // Just before the new files are unpacked, then while the package is configured.
    for (const step of ['list-units', 'daemon-reload']) {
      const service = running();
      service.sandbox.write('run/test/kill-dpkg-at', step);
      const deb = build({ version: '1.2.4' });
      const failure = install(service.sandbox, deb);
      expect(failure.status).toBe(100);
      expect(failure.output).toContain('only partly installed');
      expect(service.units()).toEqual([]);
      expect(install(service.sandbox, deb)).toMatchObject({ status: 0 });
      expectRunning(service, '1.2.4');
    }
  });

  test('a host or a space that does not start is reported, and the host is never disabled', () => {
    const space = running();
    space.sandbox.write(`run/test/broken-${guest}`, '');
    const result = install(space.sandbox, build({ version: '1.2.4' }));
    expect(result.status).toBe(1);
    expect(result.output).toContain(`did not start: macro-server@${guest}.service`);
    expect(space.units()).toEqual(allUnits(space).filter((unit) => !unit.includes(guest)));
    expect(space.actions().filter((action) => /^disable/.test(action))).toEqual([]);

    const host = running();
    host.sandbox.write('run/test/host-status', '1\n');
    const deb = build({ version: '1.2.4' });
    expect(install(host.sandbox, deb).output).toContain('macro-server-host.service did not start');
    rmSync(join(host.sandbox.path, 'run/test/host-status'));
    expect(install(host.sandbox, deb).status).toBe(0);
    expectRunning(host, '1.2.4');
  });

  test('apt or dpkg alone cannot replace the program of a running service', () => {
    const service = running();
    const { sandbox } = service;
    copyFileSync(build({ version: '1.2.4' }), join(sandbox.path, 'input/new.deb'));
    const result = sandbox.run(['dpkg', '--install', '/input/new.deb']);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Update it with install.sh');
    expectUntouched(service);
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
  test.skipIf(!process.env.MACRO_SERVER_TEST_BINARY)('the real server opens storage with its key and waits for association', () => {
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
    expect(result.output).toContain('SPACE_ADMISSION_CLOSED: the space is not associated yet');
    expect(result.status).toBe(78);
    expect(readdirSync(join(sandbox.path, root, 'data'))).toContain('macro.db');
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
