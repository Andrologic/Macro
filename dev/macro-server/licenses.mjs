// Collects the licenses of what the Macro Server program contains. See
// docs/macro-server/installation.md.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGETS = { arm64: 'aarch64-unknown-linux-gnu', amd64: 'x86_64-unknown-linux-gnu' };

// Reviewed licenses, all compatible with the AGPL-3.0-or-later of Macro. Any other
// one stops the build until somebody reads it.
const REVIEWED_LICENSES = new Set([
  '0BSD', 'AGPL-3.0-or-later', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BSL-1.0', 'CDLA-Permissive-2.0',
  'ISC', 'LLVM-exception', 'MIT', 'MIT-0', 'Unicode-3.0', 'Unlicense', 'Zlib',
]);

// Published without a license text. These copies come from the tagged sources.
const MISSING_TEXTS = {
  'uuid-simd 0.8.0': 'nugine-simd-0.8.0.txt',
  'vsimd 0.8.0': 'nugine-simd-0.8.0.txt',
};

const LICENSE_FILE = /^(?:(?:un)?licen[cs]es?|copying|copyright|notices?)(?:[-._].*)?$/i;
const SOURCE_FILE = /\.(?:rs|c|h|js|py|toml|ya?ml|json)$/i;
// Never compiled in the program.
const UNUSED_DIRECTORIES = new Set(['tests', 'test', 'examples', 'benches', 'fuzz', 'target']);

/** Paths of the license files of a crate and of the sources it bundles. */
export function licenseFiles(directory) {
  const found = [];
  const visit = (path, inLicenses) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || UNUSED_DIRECTORIES.has(entry.name)) continue;
        visit(child, inLicenses || /^licen[cs]es$/i.test(entry.name));
      } else if (entry.isFile() && !SOURCE_FILE.test(entry.name) && (inLicenses || LICENSE_FILE.test(entry.name))) {
        found.push(relative(directory, child));
      }
    }
  };
  visit(directory, false);
  return found.sort();
}

function checkLicense({ name, version, license }) {
  const identifiers = (license || '').split(/[\s()/]+/).filter((word) => word && !['OR', 'AND', 'WITH'].includes(word));
  const unknown = identifiers.filter((identifier) => !REVIEWED_LICENSES.has(identifier));
  if (identifiers.length === 0 || unknown.length > 0) {
    throw new Error(`The license of ${name} ${version} was not reviewed: ${license || 'none declared'}`);
  }
}

/** Text of the notices, from `{ name, version, license, repository, source, directory }`.
 * Each distinct text appears once. A crate without any text is an error. */
export function formatNotices(crates) {
  const texts = new Map();
  const add = (label, text) => {
    const content = text.replace(/\r\n/g, '\n').split('\n').map((line) => line.trimEnd()).join('\n').replace(/^\n+|\n+$/g, '');
    if (!content) throw new Error(`An empty license text was found: ${label}`);
    texts.set(content, [...(texts.get(content) || []), label]);
  };
  const sorted = [...crates].sort((a, b) => (`${a.name} ${a.version}` < `${b.name} ${b.version}` ? -1 : 1));
  for (const crate of sorted) {
    checkLicense(crate);
    const label = `${crate.name} ${crate.version}`;
    let owner = crate;
    let files = licenseFiles(crate.directory);
    if (files.length === 0) {
      // Some workspaces only publish the text with one of their crates.
      owner = sorted.find((other) => other !== crate && crate.repository && other.repository === crate.repository &&
        other.license === crate.license && licenseFiles(other.directory).length > 0);
      files = owner ? licenseFiles(owner.directory) : [];
    }
    for (const file of files) add(`${label} (${file})`, readFileSync(join(owner.directory, file), 'utf8'));
    if (files.length === 0) {
      const copy = MISSING_TEXTS[label];
      if (!copy) throw new Error(`${label} has no license text. Add it to dev/macro-server/licenses.`);
      add(label, readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'licenses', copy), 'utf8'));
    }
  }
  const rule = '='.repeat(78);
  return [
    'Third-party software in Macro Server',
    '',
    'The program contains code from these packages, or code that they generated. The',
    'license texts follow. The Rust standard library has its own file,',
    'rust-standard-library.html.',
    '',
    ...sorted.map(({ name, version, license, source }) => `${name} ${version}\n    License: ${license}\n    Source: ${source}`),
    '',
    ...[...texts].flatMap(([text, labels]) => [rule, ...labels, rule, '', text, '']),
  ].join('\n');
}

function cargo(repository, env, args) {
  const result = spawnSync('cargo', [...args, '--locked', '--manifest-path', join(repository, 'src-tauri/Cargo.toml')], {
    cwd: repository, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** Third-party crates that `cargo build -p macro-server` uses for this architecture. */
export function serverCrates(repository, architecture, env = process.env) {
  // The metadata merge the features of the whole workspace, unlike this tree.
  const tree = cargo(repository, env, ['tree', '-p', 'macro-server', '-e', 'normal', '--prefix', 'none', '--no-dedupe', '-f', '{p}', '--target', TARGETS[architecture]]);
  const used = new Set(tree.split('\n').filter(Boolean).map((line) => line.replace(/^(\S+) v(\S+).*$/, '$1 $2')));
  const { packages } = JSON.parse(cargo(repository, env, ['metadata', '--format-version', '1', '--filter-platform', TARGETS[architecture]]));
  const crates = [];
  for (const label of used) {
    const matches = packages.filter(({ name, version }) => `${name} ${version}` === label);
    if (matches.length !== 1) throw new Error(`${label} is not a single package of Cargo.lock.`);
    const [{ name, version, license, repository: home, source, manifest_path: manifest }] = matches;
    // Only the crates of this repository have no source. The package has its license.
    if (source === null) continue;
    crates.push({
      name, version, license, repository: home, directory: dirname(manifest),
      source: source.startsWith('git+') ? source.slice(4) : `https://crates.io/crates/${name}/${version}`,
    });
  }
  return crates;
}

/** What the package publishes beside the license of Macro. */
export function serverNotices(repository, architecture, env = process.env) {
  // From src-tauri, so that rust-toolchain.toml selects the compiler of the build.
  const { stdout, status } = spawnSync('rustc', ['--print', 'sysroot'], { cwd: join(repository, 'src-tauri'), env, encoding: 'utf8' });
  const library = status === 0 && join(stdout.trim(), 'share/doc/rust/COPYRIGHT-library.html');
  if (!library || !existsSync(library)) throw new Error('The notices of the Rust standard library are missing from the toolchain.');
  return { thirdParty: formatNotices(serverCrates(repository, architecture, env)), rust: readFileSync(library, 'utf8') };
}
