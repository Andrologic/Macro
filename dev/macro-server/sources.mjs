#!/usr/bin/env bun
// Online step on a disposable builder. No signing material or existing Cargo cache.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { copyrightFile, debianVersion } from './build-package.mjs';
import { serverNotices } from './licenses.mjs';

const macro = 'https://github.com/Andrologic/Macro.git';
const argentic = 'https://github.com/Andrologic/argentic.git';
const commit = /^[0-9a-f]{40}$/;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function argenticRevision(manifest, lock) {
  const dependencies = Bun.TOML.parse(manifest).workspace.dependencies;
  const packages = Bun.TOML.parse(lock).package;
  const revision = dependencies['argentic-core'].rev;
  for (const name of ['argentic-core', 'argentic-harness', 'argentic-runtime']) {
    const dependency = dependencies[name];
    const matches = packages.filter((pkg) => pkg.name === name);
    if (!commit.test(revision) || dependency?.git !== argentic || dependency.rev !== revision ||
      matches.length !== 1 || matches[0].source !== `git+${argentic}?rev=${revision}#${revision}`) {
      throw new Error(`Inconsistent Argentic source for ${name}.`);
    }
  }
  return revision;
}

export function checkout(url, revision, path, env) {
  if (!commit.test(revision)) throw new Error('Expected a full Git revision.');
  const git = (...args) => execFileSync('git', args, { cwd: dirname(path), env, stdio: ['ignore', 'ignore', 'pipe'] });
  git('clone', '--filter=blob:none', '--no-checkout', '--single-branch', '--branch', 'main', '--no-tags', url, path);
  try {
    git('-C', path, 'merge-base', '--is-ancestor', revision, 'refs/remotes/origin/main');
  } catch (cause) {
    throw new Error(`${revision} is unavailable or not integrated into main at ${url}.`, { cause });
  }
  git('-C', path, 'checkout', '--detach', revision);
}

export function sourceEvidence(root, revision, checkArgentic, notices = serverNotices) {
  const read = (file) => readFileSync(join(root, file), 'utf8');
  const lock = read('src-tauri/Cargo.lock');
  const argenticCommit = argenticRevision(read('src-tauri/Cargo.toml'), lock);
  checkArgentic(argentic, argenticCommit);
  const version = debianVersion(JSON.parse(read('package.json')).version);
  const licenses = {};
  for (const architecture of ['amd64', 'arm64']) {
    const { thirdParty, rust } = notices(root, architecture);
    licenses[architecture] = {
      copyright: sha256(copyrightFile(revision, root)),
      'third-party-licenses.txt': sha256(thirdParty),
      'rust-standard-library.html': sha256(rust),
    };
  }
  return {
    format: 1, revision, version, argenticCommit, lock: sha256(lock),
    installer: sha256(read('dev/macro-server/install.sh')), licenses,
  };
}

export function checkSources(path, digest, details) {
  if (!path || !digest) throw new Error('Official releases require --sources and --sources-sha256.');
  const bytes = readFileSync(path);
  if (sha256(bytes) !== digest) throw new Error('Unexpected source evidence digest.');
  const evidence = JSON.parse(bytes);
  if (evidence.format !== 1 || !commit.test(evidence.argenticCommit) || !/^[0-9a-f]{64}$/.test(evidence.lock)
    || evidence.revision !== details.revision || evidence.version !== details.version || evidence.installer !== details.installerDigest) {
    throw new Error('Source evidence differs from the release.');
  }
  for (const { architecture, licenses } of details.packages) {
    for (const [name, hash] of Object.entries(licenses)) {
      if (evidence.licenses?.[architecture]?.[name] !== hash) throw new Error(`Unexpected ${architecture} ${name}.`);
    }
  }
  return { sha256: digest, argenticCommit: evidence.argenticCommit, lock: evidence.lock };
}

if (import.meta.main) {
  const [revision, output] = process.argv.slice(2);
  if (!output || process.argv.length !== 4) throw new Error('usage: sources.mjs <full Macro revision> <new evidence file>');
  const destination = resolve(output);
  const work = mkdtempSync(join(tmpdir(), 'macro-sources-'));
  const root = join(work, 'Macro');
  try {
    const { PATH, RUSTUP_HOME, HOME } = process.env;
    const env = {
      PATH, HOME: work, RUSTUP_HOME: RUSTUP_HOME || join(HOME, '.rustup'), CARGO_HOME: join(work, 'cargo'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    };
    checkout(macro, revision, root, env);
    const evidence = sourceEvidence(root, revision,
      (url, rev) => checkout(url, rev, join(work, 'argentic'), env),
      (repository, arch) => serverNotices(repository, arch, env));
    const bytes = JSON.stringify(evidence, null, 2) + '\n';
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
    console.log(`${sha256(bytes)}  ${destination}`);
  } catch (error) {
    console.error(`macro-server sources: ${error.message}`);
    process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
