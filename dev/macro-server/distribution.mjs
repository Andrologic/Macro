#!/usr/bin/env bun
// Gathers the unsigned packages of both architectures, then checks the directory once
// its maintainer signed it. It never signs, uploads or creates a key. See
// docs/macro-server/installation.md.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const INSTALLER = 'install.sh';
const CHECKSUMS = 'SHA256SUMS';
const KEYRING = 'macro-server.gpg';
const ARCHITECTURES = ['amd64', 'arm64'];
const NOTICES = ['copyright', 'third-party-licenses.txt', 'rust-standard-library.html'];

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Read what the package says, and require its notices. */
function inspectPackage(path) {
  const field = (name) => run('dpkg-deb', ['--field', path, name]).trim();
  if (field('Package') !== 'macro-server') throw new Error(`${path} is not a Macro Server package.`);
  const root = mkdtempSync(join(tmpdir(), 'macro-server-notices-'));
  try {
    run('dpkg-deb', ['--extract', path, root]);
    const [copyright] = NOTICES.map((name) => {
      const notice = join(root, 'usr/share/doc/macro-server', name);
      const text = existsSync(notice) ? readFileSync(notice, 'utf8') : '';
      if (!text.trim()) throw new Error(`${path} does not contain ${name}.`);
      return text;
    });
    const revision = copyright.match(/^Revision: (.+)$/m)?.[1] || '';
    if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error(`${path} was not built from a commit: ${revision || 'no revision'}`);
    return { path, architecture: field('Architecture'), version: field('Version'), revision };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Packages of the same version and commit, one for each architecture. */
function inspectPackages(paths) {
  const packages = paths.map(inspectPackage).sort((a, b) => (a.architecture < b.architecture ? -1 : 1));
  if (packages.map(({ architecture }) => architecture).join() !== ARCHITECTURES.join()) {
    throw new Error('Exactly one package is needed for each architecture: amd64 and arm64.');
  }
  for (const name of ['version', 'revision']) {
    if (packages[0][name] !== packages[1][name]) {
      throw new Error(`The packages have different ${name}s: ${packages.map((item) => item[name]).join(', ')}`);
    }
  }
  return packages.map((item) => ({ ...item, name: `macro-server_${item.version}_${item.architecture}.deb` }));
}

const checksums = (directory, names) => names.map((name) => `${sha256(join(directory, name))}  ${name}\n`).join('');

/** Fill a new directory with everything but the signatures and the public key. */
export function prepareDistribution({ packages, output }) {
  if (existsSync(output) && readdirSync(output).length > 0) throw new Error(`${output} is not empty.`);
  const found = inspectPackages(packages);
  mkdirSync(output, { recursive: true });
  const add = (source, name) => {
    copyFileSync(source, join(output, name));
    chmodSync(join(output, name), 0o644);
  };
  for (const { path, name } of found) add(path, name);
  add(join(dirname(fileURLToPath(import.meta.url)), INSTALLER), INSTALLER);
  const names = [INSTALLER, ...found.map(({ name }) => name)];
  writeFileSync(join(output, CHECKSUMS), checksums(output, names), { mode: 0o644 });
  return { version: found[0].version, revision: found[0].revision, toSign: [CHECKSUMS, ...names.slice(1)] };
}

/** Check a signed directory as a machine would, and refuse anything unexpected in it. */
export function checkDistribution({ directory, fingerprint }) {
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) throw new Error('The fingerprint must have 40 uppercase hexadecimal digits.');
  const entries = readdirSync(directory).sort();
  const found = inspectPackages(entries.filter((name) => name.endsWith('.deb')).map((name) => join(directory, name)));
  const names = [INSTALLER, ...found.map(({ name }) => name)];
  const signed = [CHECKSUMS, ...names.slice(1)];
  const expected = [...names, CHECKSUMS, KEYRING, ...signed.map((name) => `${name}.sig`)].sort();
  if (entries.join('\n') !== expected.join('\n')) {
    throw new Error(`The directory must contain exactly: ${expected.join(', ')}. Found: ${entries.join(', ')}`);
  }
  if (readFileSync(join(directory, CHECKSUMS), 'utf8') !== checksums(directory, names)) {
    throw new Error(`${CHECKSUMS} does not match the files.`);
  }
  const home = mkdtempSync(join(tmpdir(), 'macro-server-gpg-'));
  try {
    const keyring = resolve(directory, KEYRING);
    const keys = run('gpg', ['--homedir', home, '--batch', '--no-autostart', '--with-colons', '--show-keys', keyring]);
    if (/^(?:sec|ssb):/m.test(keys)) throw new Error(`${KEYRING} contains a private key. Do not publish it.`);
    for (const name of signed) {
      const path = join(directory, name);
      // Same rules as install.sh: one signature, from this key or its subkeys, neither expired nor revoked.
      const { stdout, status } = spawnSync('gpgv', ['--homedir', home, '--keyring', keyring, '--weak-digest', 'SHA1', '--status-fd', '1', `${path}.sig`, path], { encoding: 'utf8' });
      const results = (stdout || '').match(/^\[GNUPG:\] (?:GOODSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|BADSIG|ERRSIG) /gm) || [];
      const signer = (stdout || '').match(/^\[GNUPG:\] VALIDSIG .* ([0-9A-F]{40})$/m)?.[1];
      if (status !== 0 || results.join() !== '[GNUPG:] GOODSIG ' || signer !== fingerprint) {
        throw new Error(`${name} does not have a single valid signature of ${fingerprint}.`);
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return { version: found[0].version, revision: found[0].revision };
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true, options: { output: { type: 'string' }, fingerprint: { type: 'string' } },
    });
    const [action, ...paths] = positionals;
    if (action === 'prepare' && values.output && paths.length > 0) {
      const { version, revision, toSign } = prepareDistribution({ packages: paths, output: resolve(values.output) });
      console.log(`Unsigned distribution of Macro Server ${version}, from ${revision}: ${resolve(values.output)}`);
      console.log(`To sign: ${toSign.join(', ')}. Then add ${KEYRING}.`);
    } else if (action === 'check' && values.fingerprint && paths.length === 1) {
      const { version, revision } = checkDistribution({ directory: paths[0], fingerprint: values.fingerprint });
      console.log(`Macro Server ${version}, from ${revision}, is complete and signed by ${values.fingerprint}.`);
    } else {
      throw new Error('usage: distribution.mjs prepare --output <directory> <amd64.deb> <arm64.deb> | check --fingerprint <key> <directory>');
    }
  } catch (error) {
    console.error(`macro-server distribution: ${error.message}`);
    process.exitCode = 1;
  }
}
