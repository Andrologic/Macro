#!/usr/bin/env bun
// Builds the unsigned Macro Server package for Ubuntu 24.04. See
// docs/macro-server/installation.md.

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { serverNotices } from './licenses.mjs';

const sources = join(dirname(fileURLToPath(import.meta.url)), 'package');
const repository = resolve(sources, '../../..');
const buildRoots = [
  [resolve(process.env.CARGO_HOME || join(homedir(), '.cargo')), '/cargo'],
  [repository, '/macro'],
];

const HOST_ARCHITECTURES = { arm64: 'arm64', x64: 'amd64' };
const ELF_MACHINES = { 62: 'amd64', 183: 'arm64' };
const ELF64_LE = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
// Ubuntu 24.04 ships glibc 2.39.
const MAX_GLIBC = 39;
// Packages of the libraries that the program may load. Any other is a mistake.
const LIBRARY_PACKAGES = [
  [/^(?:lib(?:c|m|dl|rt|pthread)\.so\.\d+|ld-linux-[a-z0-9-]+\.so\.\d+)$/, 'libc6 (>= 2.39)'],
  [/^libgcc_s\.so\.1$/, 'libgcc-s1'],
  [/^lib(?:ssl|crypto)\.so\.3$/, 'libssl3t64 (>= 3.0.13)'],
];
const REQUIRED_PACKAGES = ['apparmor', 'bubblewrap (>= 0.9.0)', 'passwd', 'systemd (>= 255)'];
// Message of src/reference.rs, which only the `reference` feature compiles.
const REFERENCE_MARKER = 'foreign read accepted';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${(result.stderr || '').trim()}`);
  return result.stdout;
}

/** Debian orders `~` before the end of a version, as SemVer does for `-`. */
export function debianVersion(version) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(version)) throw new Error(`Unsupported version: ${version}`);
  return version.replace('-', '~');
}

// Argentic can finish a build without its embedded command helper. Require
// the diagnostic from argentic-harness/src/tools/shell/linux/relay.rs inside
// a loadable segment of a second ELF. Both ET_EXEC and ET_DYN builds occur.
function hasCommandHelper(bytes, machine) {
  for (let base = bytes.indexOf(ELF64_LE, 64); base !== -1; base = bytes.indexOf(ELF64_LE, base + 1)) {
    if (base + 64 > bytes.length) break;
    const type = bytes.readUInt16LE(base + 16);
    if ((type !== 2 && type !== 3) || bytes.readUInt16LE(base + 18) !== machine) continue;
    // Elf64_Ehdr: e_phoff, e_phentsize, e_phnum. Each Elf64_Phdr is 56 bytes.
    const table = base + Number(bytes.readBigUInt64LE(base + 32));
    const end = table + bytes.readUInt16LE(base + 56) * 56;
    if (bytes.readUInt16LE(base + 54) !== 56 || table < base + 64 || end > bytes.length) continue;
    for (let entry = table; entry < end; entry += 56) {
      if (bytes.readUInt32LE(entry) !== 1) continue; // PT_LOAD
      const start = base + Number(bytes.readBigUInt64LE(entry + 8));
      const limit = start + Number(bytes.readBigUInt64LE(entry + 32));
      if (limit <= bytes.length && bytes.subarray(start, limit).includes('Landlock is required but unavailable')) return true;
    }
  }
  return false;
}

/** Refuse a program that must not be distributed. Otherwise, return its Debian
 * architecture and the packages of its libraries. */
export function inspectBinary(path) {
  const bytes = readFileSync(path);
  const machine = bytes.length >= 64 && bytes.subarray(0, ELF64_LE.length).equals(ELF64_LE) && bytes.readUInt16LE(18);
  const architecture = ELF_MACHINES[machine];
  if (!architecture) throw new Error('The program must be a 64-bit Linux binary for ARM64 or x86-64.');
  if (bytes.includes(REFERENCE_MARKER)) throw new Error('The program contains the reference simulation.');
  // An externally built package may come from a different user's Cargo cache.
  if (bytes.includes('/.cargo/registry/src/') || bytes.includes('/.cargo/git/checkouts/') ||
      buildRoots.some(([source, destination]) => source !== destination && bytes.includes(`${source}/`))) {
    throw new Error('The program contains a local build path. Rebuild with the package script.');
  }

  const details = run('readelf', ['--wide', '--dynamic', '--version-info', path], {
    env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024,
  });
  const libraries = [...details.matchAll(/\(NEEDED\).*\[(.+)\]/g)].map((match) => match[1]);
  const packageOf = (library) => LIBRARY_PACKAGES.find(([pattern]) => pattern.test(library))?.[1];
  const foreign = libraries.filter((library) => !packageOf(library));
  if (foreign.length > 0) throw new Error(`Unexpected libraries: ${foreign.join(', ')}`);
  for (const [, major, minor] of details.matchAll(/\bGLIBC_(\d+)\.(\d+)/g)) {
    if (Number(major) !== 2 || Number(minor) > MAX_GLIBC) {
      throw new Error(`The program needs glibc ${major}.${minor}, newer than Ubuntu 24.04.`);
    }
  }
  if (!hasCommandHelper(bytes, machine)) {
    throw new Error(`Missing Argentic command helper for ${architecture}. Check the target Rust libraries and linker, then rebuild.`);
  }
  return { architecture, libraryPackages: [...new Set(libraries.map(packageOf))].sort() };
}

function compile() {
  // Rust's path remapping does not reach __FILE__ in native dependencies.
  const maps = buildRoots.map(([source, destination]) => `${source}=${destination}`);
  const flags = maps.map((map) => `--remap-path-prefix=${map}`);
  // cc-rs parses shell quoting so a checkout path can contain whitespace.
  const native = maps.map((map) => `'-ffile-prefix-map=${map.replaceAll("'", "'\\''")}'`).join(' ');
  const target = resolve(process.env.CARGO_TARGET_DIR || join(repository, 'src-tauri/target'), 'macro-server-package');
  run('cargo', ['build', '--locked', '--release', '--manifest-path', join(repository, 'src-tauri/Cargo.toml'), '-p', 'macro-server'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f'),
      CC_SHELL_ESCAPED_FLAGS: '1',
      CFLAGS: [process.env.CFLAGS, native].filter(Boolean).join(' '),
      CXXFLAGS: [process.env.CXXFLAGS, native].filter(Boolean).join(' '),
      CARGO_PROFILE_RELEASE_STRIP: 'symbols',
      CARGO_TARGET_DIR: target,
    },
  });
  return join(target, 'release/macro-server');
}

function controlFile({ version, architecture, installedSize, depends }) {
  return `Package: macro-server
Version: ${version}
Architecture: ${architecture}
Maintainer: Andrologic
Installed-Size: ${installedSize}
Depends: ${depends.join(', ')}
Section: net
Priority: optional
Homepage: https://github.com/Andrologic/Macro
Description: Private host for Macro's agentic systems
 Runs each private space as its own unprivileged systemd service.
`;
}

/** The license of Macro, after where to find the corresponding source. */
export function copyrightFile(revision, root = repository) {
  return `Macro Server
Source: https://github.com/Andrologic/Macro
Revision: ${revision}
License: AGPL-3.0-or-later, below

third-party-licenses.txt and rust-standard-library.html, in this directory, cover
the other software that the program contains.

${readFileSync(join(root, 'LICENSE'), 'utf8')}`;
}

/** Commit of the sources, marked when the working tree differs from it. */
function sourceRevision() {
  const revision = run('git', ['rev-parse', 'HEAD'], { cwd: repository }).trim();
  return run('git', ['status', '--porcelain'], { cwd: repository }) ? `${revision} with local changes` : revision;
}

/** Assemble the package. The same inputs and date give the same bytes. */
export function buildPackage({ binary, output, version, epoch, revision, notices }) {
  const { architecture, libraryPackages } = inspectBinary(binary);
  const packageVersion = debianVersion(version);
  const root = mkdtempSync(join(tmpdir(), 'macro-server-package-'));
  try {
    // Do not depend on the umask of the caller.
    const directory = (path) => {
      let current = root;
      chmodSync(root, 0o755);
      for (const part of path.split('/')) {
        current = join(current, part);
        mkdirSync(current, { recursive: true });
        chmodSync(current, 0o755);
      }
    };
    const install = (source, path, mode = 0o644) => {
      directory(dirname(path));
      copyFileSync(source, join(root, path));
      chmodSync(join(root, path), mode);
    };
    const write = (content, path) => {
      directory(dirname(path));
      writeFileSync(join(root, path), content);
      chmodSync(join(root, path), 0o644);
    };
    install(binary, 'usr/lib/macro-server/macro-server', 0o755);
    install(join(sources, 'macro-server-setup'), 'usr/sbin/macro-server-setup', 0o755);
    for (const unit of ['macro-server@.service', 'macro-server-host.service', 'macro-server-host.socket']) {
      install(join(sources, unit), `usr/lib/systemd/system/${unit}`);
    }
    install(join(sources, 'apparmor'), 'etc/apparmor.d/macro-server');
    write(copyrightFile(revision), 'usr/share/doc/macro-server/copyright');
    write(notices.thirdParty, 'usr/share/doc/macro-server/third-party-licenses.txt');
    write(notices.rust, 'usr/share/doc/macro-server/rust-standard-library.html');
    for (const script of ['preinst', 'postinst', 'prerm', 'postrm']) install(join(sources, script), `DEBIAN/${script}`, 0o755);
    write('/etc/apparmor.d/macro-server\n', 'DEBIAN/conffiles');
    const noticesSize = Buffer.byteLength(notices.thirdParty) + Buffer.byteLength(notices.rust);
    const installedSize = Math.ceil((statSync(binary).size + noticesSize) / 1024) + 64;
    write(controlFile({
      version: packageVersion, architecture, installedSize, depends: [...libraryPackages, ...REQUIRED_PACKAGES],
    }), 'DEBIAN/control');

    mkdirSync(output, { recursive: true });
    const path = join(output, `macro-server_${packageVersion}_${architecture}.deb`);
    run('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', root, path], {
      env: { ...process.env, SOURCE_DATE_EPOCH: String(epoch) },
    });
    return path;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { output: { type: 'string' }, binary: { type: 'string' } } });
    if (!values.output) throw new Error('usage: build-package.mjs --output <directory> [--binary <program>]');
    if (!values.binary && (process.platform !== 'linux' || !HOST_ARCHITECTURES[process.arch])) {
      throw new Error('Build on Linux ARM64 or x86-64, or give a program with --binary.');
    }
    const { version } = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'));
    const epoch = process.env.SOURCE_DATE_EPOCH || run('git', ['log', '-1', '--format=%ct'], { cwd: repository }).trim();
    // Before the build, which lasts longer than a mistake should.
    const revision = sourceRevision();
    const binary = values.binary ? resolve(values.binary) : compile();
    const notices = serverNotices(repository, inspectBinary(binary).architecture);
    const path = buildPackage({ binary, output: resolve(values.output), version, epoch, revision, notices });
    console.log(`Unsigned package: ${path}`);
  } catch (error) {
    console.error(`macro-server package: ${error.message}`);
    process.exitCode = 1;
  }
}
