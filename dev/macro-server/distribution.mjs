#!/usr/bin/env bun
// Gathers the unsigned packages of both architectures, then checks the directory once
// its maintainer signed it. It never signs, uploads or creates a key. See
// docs/macro-server/installation.md.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { inspectBinary } from './build-package.mjs';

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
    const licenses = {};
    const [copyright] = NOTICES.map((name) => {
      const notice = join(root, 'usr/share/doc/macro-server', name);
      const text = existsSync(notice) && lstatSync(notice).isFile() ? readFileSync(notice, 'utf8') : '';
      if (!text.trim()) throw new Error(`${path} does not contain ${name}.`);
      licenses[name] = sha256(notice);
      return text;
    });
    const revision = copyright.match(/^Revision: (.+)$/m)?.[1] || '';
    if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error(`${path} was not built from a commit: ${revision || 'no revision'}`);
    const { architecture } = inspectBinary(join(root, 'usr/lib/macro-server/macro-server'));
    if (architecture !== field('Architecture')) throw new Error(`${path} does not match the binary architecture.`);
    return { path, architecture, version: field('Version'), revision, licenses };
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

const digests = (directory, names) => Object.fromEntries(names.map((name) => [name, sha256(join(directory, name))]));
const checksums = (hashes) => Object.entries(hashes).map(([name, hash]) => `${hash}  ${name}\n`).join('');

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
  writeFileSync(join(output, CHECKSUMS), checksums(digests(output, names)), { mode: 0o644 });
  return { version: found[0].version, revision: found[0].revision, toSign: [CHECKSUMS, ...names.slice(1)] };
}

/** Check a staged or signed directory as a machine would, and refuse anything unexpected in it. */
export function verifyDistribution({ directory, fingerprint, unsigned = false }) {
  if (!unsigned && !/^[0-9A-F]{40}$/.test(fingerprint)) throw new Error('The fingerprint must have 40 uppercase hexadecimal digits.');
  const entries = readdirSync(directory).sort();
  for (const name of entries) {
    const file = lstatSync(join(directory, name));
    if (!file.isFile()) throw new Error(`${name} must be a regular file.`);
    const limit = name.endsWith('.deb') ? 536870912 : 65536;
    if (name !== INSTALLER && file.size > limit) throw new Error(`${name} exceeds the installer limit.`);
  }
  const found = inspectPackages(entries.filter((name) => name.endsWith('.deb')).map((name) => join(directory, name)));
  const names = [INSTALLER, ...found.map(({ name }) => name)];
  const signed = [CHECKSUMS, ...names.slice(1)];
  const signatures = unsigned ? [] : [KEYRING, ...signed.map((name) => `${name}.sig`)];
  const expected = [...names, CHECKSUMS, ...signatures].sort();
  if (entries.length !== expected.length || entries.some((name, i) => name !== expected[i])) {
    throw new Error(`The directory must contain exactly: ${expected.join(', ')}. Found: ${entries.join(', ')}`);
  }
  const hashes = digests(directory, names);
  const manifest = checksums(hashes);
  if (readFileSync(join(directory, CHECKSUMS), 'utf8') !== manifest) {
    throw new Error(`${CHECKSUMS} does not match the files.`);
  }
  if (!unsigned) verifySignatures(directory, signed, manifest, fingerprint);
  return {
    files: entries.map((name) => ({ name, sha256: hashes[name] ?? sha256(join(directory, name)) })),
    packages: found.map(({ architecture, name, licenses }) => ({ architecture, name, licenses })),
    version: found[0].version, revision: found[0].revision, installerDigest: manifest.slice(0, 64),
    manifestDigest: createHash('sha256').update(manifest).digest('hex'),
  };
}

function verifySignatures(directory, signed, manifest, fingerprint) {
  const home = mkdtempSync(join(tmpdir(), 'macro-server-gpg-'));
  try {
    const keyring = resolve(directory, KEYRING);
    // Verify the exact bytes from which we will take the installer digest.
    writeFileSync(join(home, CHECKSUMS), manifest);
    const keys = run('gpg', ['--homedir', home, '--batch', '--no-autostart', '--with-colons', '--show-keys', keyring]);
    if (/^(?:sec|ssb):/m.test(keys)) throw new Error(`${KEYRING} contains a private key. Do not publish it.`);
    if (keys.match(/^pub:/gm)?.length !== 1) throw new Error(`${KEYRING} must contain exactly one public key.`);
    for (const name of signed) {
      const path = join(directory, name);
      // Same rules as install.sh: one signature, from this key or its subkeys, neither expired nor revoked.
      const payload = name === CHECKSUMS ? join(home, CHECKSUMS) : path;
      const { stdout, status } = spawnSync('gpgv', ['--homedir', home, '--keyring', keyring, '--weak-digest', 'SHA1', '--status-fd', '1', `${path}.sig`, payload], { encoding: 'utf8' });
      const results = (stdout || '').match(/^\[GNUPG:\] (?:GOODSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|BADSIG|ERRSIG) /gm) || [];
      const signer = (stdout || '').match(/^\[GNUPG:\] VALIDSIG .* ([0-9A-F]{40})$/m)?.[1];
      if (status !== 0 || results.join() !== '[GNUPG:] GOODSIG ' || signer !== fingerprint) {
        throw new Error(`${name} does not have a single valid signature of ${fingerprint}.`);
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export function checkDistribution({ directory, fingerprint }) {
  const { version, revision } = verifyDistribution({ directory, fingerprint });
  return { version, revision };
}

/** Only public, literal HTTPS addresses in the command. No credentials or query strings. */
export function address(option, value) {
  const url = URL.canParse(value) && new URL(value);
  const originOnly = option !== '--from';
  const base = originOnly ? value : value?.replace(/\/$/, '');
  if (!url || url.protocol !== 'https:' || url.username || url.password
    || url.port === '0' || url.hostname.length > 253
    || url.hostname.split('.').some((label) => label.length > 63 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))
    || !/^\/[a-zA-Z0-9._~+/-]*$/.test(url.pathname)
    || base !== (originOnly ? url.origin : url.origin + url.pathname.replace(/\/$/, ''))) {
    throw new Error(`${option} needs a canonical HTTPS ${originOnly ? 'origin' : 'address'}.`);
  }
  return base;
}

export function validateRetentionDays(retentionDays) {
  if (!/^[1-9][0-9]{0,4}$/.test(retentionDays) || Number(retentionDays) > 65535) {
    throw new Error('--retention-days must be between 1 and 65535.');
  }
}

export function installationDetails({ directory, fingerprint, from, relay, retentionDays }) {
  const base = address('--from', from);
  address('--relay', relay);
  validateRetentionDays(retentionDays);
  const verified = verifyDistribution({ directory, fingerprint });
  const { installerDigest, manifestDigest } = verified;
  const command = `(
  work=$(mktemp -d /tmp/macro-server.XXXXXXXXXX) || exit 1
  trap 'rm -f -- "$work/install.sh" && rmdir -- "$work"' EXIT
  cd "$work" &&
  curl --disable --proto '=https' --tlsv1.2 -fsSL -o install.sh '${base}/install.sh' &&
  echo '${installerDigest}  install.sh' | sha256sum --check --strict - &&
  echo 'Relay: ${relay}. Data retention after space removal: ${retentionDays} day(s).' &&
  sudo sh install.sh --from '${base}' --fingerprint '${fingerprint}' --manifest-sha256 '${manifestDigest}' --relay '${relay}' --retention-days ${retentionDays}
)`;
  return { ...verified, command };
}

export function installationCommand(options) {
  return installationDetails(options).command;
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true, options: {
        output: { type: 'string' }, fingerprint: { type: 'string' },
        from: { type: 'string' }, relay: { type: 'string' }, 'retention-days': { type: 'string' },
      },
    });
    const [action, ...paths] = positionals;
    const retentionDays = values['retention-days'];
    if (action === 'command' && paths.length === 1 && values.fingerprint && !values.output) {
      console.log(installationCommand({ directory: paths[0], ...values, retentionDays }));
    } else if (values.from !== undefined || values.relay !== undefined || retentionDays !== undefined) {
      throw new Error('--from, --relay and --retention-days are only for command.');
    } else if (action === 'prepare' && values.output && paths.length > 0) {
      const { version, revision, toSign } = prepareDistribution({ packages: paths, output: resolve(values.output) });
      console.log(`Unsigned distribution of Macro Server ${version}, from ${revision}: ${resolve(values.output)}`);
      console.log(`To sign: ${toSign.join(', ')}. Then add ${KEYRING}.`);
    } else if (action === 'check' && values.fingerprint && paths.length === 1) {
      const { version, revision } = checkDistribution({ directory: paths[0], fingerprint: values.fingerprint });
      console.log(`Macro Server ${version}, from ${revision}, is complete and signed by ${values.fingerprint}.`);
    } else {
      throw new Error('usage: distribution.mjs prepare --output <directory> <amd64.deb> <arm64.deb> | check --fingerprint <key> <directory> | command --fingerprint <key> --from <https URL> --relay <https origin> --retention-days <days> <directory>');
    }
  } catch (error) {
    console.error(`macro-server distribution: ${error.message}`);
    process.exitCode = 1;
  }
}
