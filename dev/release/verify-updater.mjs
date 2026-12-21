#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { expectedReleaseAssetNames, updaterAssetName } from './release-assets.mjs';
import { isValidPubDate, UPDATER_TARGETS } from './updater-manifest.mjs';

const STABLE_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const PREVIEW_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(?:nightly\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)|rc\.(0|[1-9][0-9]*))$/;
const RELEASE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const DEFAULT_TAURI_CONFIG = resolve(RELEASE_DIRECTORY, '../../src-tauri/tauri.conf.json');
const MINISIGN_VERIFIER_MANIFEST = resolve(RELEASE_DIRECTORY, 'minisign-verifier/Cargo.toml');

function normalizedVersion(version, channel) {
  if (typeof version !== 'string') return null;
  const value = version.replace(/^v/, '');
  if (channel === 'preview') {
    return PREVIEW_VERSION.test(value) ? value : null;
  }
  return STABLE_VERSION.test(value) ? value : null;
}

function assetNameFromUrl(value) {
  try {
    const url = new URL(value);
    const name = decodeURIComponent(url.pathname.split('/').at(-1) || '');
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || basename(name) !== name) {
      return null;
    }
    return name;
  } catch {
    return null;
  }
}

export function validateUpdaterManifest(
  manifest,
  { repository = 'Andrologic/Macro', channel = 'stable' } = {},
) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return ['Manifest must be a JSON object.'];
  }
  if (channel !== 'stable' && channel !== 'preview') {
    return [`Unsupported updater channel: ${channel}.`];
  }

  const version = normalizedVersion(manifest.version, channel);
  if (!version) {
    const expected = channel === 'preview'
      ? 'a nightly or rc semantic version'
      : 'a stable x.y.z version';
    errors.push(`Manifest version must be ${expected}; found "${manifest.version}".`);
  }
  if (typeof manifest.notes !== 'string') {
    errors.push('Manifest notes must be a string.');
  }
  if (!isValidPubDate(manifest.pub_date)) {
    errors.push('Manifest pub_date must be a valid RFC 3339 date.');
  }

  if (!manifest.platforms || typeof manifest.platforms !== 'object') {
    errors.push('Manifest platforms must be an object.');
    return errors;
  }

  const targets = Object.keys(manifest.platforms);
  const missingTargets = UPDATER_TARGETS.filter((target) => !targets.includes(target));
  if (missingTargets.length > 0) {
    errors.push(`Manifest is missing platform targets: ${missingTargets.join(', ')}.`);
  }
  const extraTargets = targets.filter((target) => !UPDATER_TARGETS.includes(target));
  if (extraTargets.length > 0) {
    errors.push(`Manifest contains unsupported platform targets: ${extraTargets.join(', ')}.`);
  }

  for (const target of UPDATER_TARGETS) {
    const platform = manifest.platforms[target];
    if (!Object.hasOwn(manifest.platforms, target)) continue;
    if (!platform || typeof platform !== 'object' || Array.isArray(platform)) {
      errors.push(`Manifest platform must be an object for ${target}.`);
      continue;
    }
    if (typeof platform.signature !== 'string' || platform.signature.trim() === '') {
      errors.push(`Manifest signature is missing for ${target}.`);
    } else if (/^https?:\/\//i.test(platform.signature.trim())) {
      errors.push(`Manifest signature for ${target} must contain signature content, not a URL.`);
    }

    if (target === 'darwin-aarch64' && platform.signature !== manifest.platforms['darwin-x86_64']?.signature) {
      errors.push('Both macOS targets must use the same universal archive signature.');
    }
    let url;
    try {
      url = new URL(platform.url);
    } catch {
      errors.push(`Manifest URL is invalid for ${target}.`);
      continue;
    }
    const releaseTag = channel === 'preview' ? 'preview' : version ? `v${version}` : null;
    const expectedPath = releaseTag
      ? `/${repository}/releases/download/${releaseTag}/`
      : `/${repository}/releases/download/`;
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || !url.pathname.startsWith(expectedPath)) {
      errors.push(`Manifest URL for ${target} must be an HTTPS URL pinned to the ${releaseTag || 'vX.Y.Z'} GitHub tag.`);
    }
    if (version && platform.url !== `https://github.com${expectedPath}${updaterAssetName(version, target)}`) {
      errors.push(`Manifest URL for ${target} must point to ${updaterAssetName(version, target)}.`);
    }
    if (!assetNameFromUrl(platform.url)) {
      errors.push(`Manifest URL has no asset name for ${target}.`);
    }
  }
  return errors;
}

function checksumEntries(checksumText) {
  const entries = new Map();
  for (const line of checksumText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/i);
    if (!match) throw new Error(`Invalid checksum line: ${line}`);
    const name = match[2].trim();
    if (entries.has(name)) throw new Error(`Duplicate checksum for ${name}.`);
    entries.set(name, match[1].toLowerCase());
  }
  return entries;
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function configuredUpdaterPublicKey(tauriConfigPath) {
  const config = JSON.parse(readFileSync(resolve(tauriConfigPath), 'utf8'));
  const publicKey = config?.plugins?.updater?.pubkey;
  if (typeof publicKey !== 'string' || publicKey.trim() === '') {
    throw new Error('Configured updater public key is missing from tauri.conf.json.');
  }
  return publicKey.trim();
}

function verifyMinisignAssets(assetPairs, publicKey, version) {
  const args = [
    'run',
    '--quiet',
    '--locked',
    '--manifest-path',
    MINISIGN_VERIFIER_MANIFEST,
    '--',
    '--public-key-b64',
    publicKey,
    '--version',
    version,
  ];
  for (const pair of assetPairs) {
    args.push('--asset', pair.assetPath, '--signature', pair.signaturePath);
  }

  const result = spawnSync('cargo', args, { encoding: 'utf8' });
  if (result.error) {
    throw new Error(`Unable to run the standalone minisign verifier: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const details = (result.stderr || result.stdout || '').trim();
    throw new Error(details || `Standalone minisign verifier exited with status ${result.status}.`);
  }
  return (result.stdout || '').trim();
}

export function verifyLocalUpdaterAssets(
  manifest,
  assetRoot,
  checksumsPath,
  { tauriConfigPath = DEFAULT_TAURI_CONFIG, publicKey } = {},
) {
  const errors = [];
  const root = resolve(assetRoot);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return [`Asset root does not exist or is not a directory: ${assetRoot}`];
  }

  const assetPairs = [];
  for (const target of UPDATER_TARGETS) {
    const platform = manifest.platforms?.[target];
    const assetName = platform ? assetNameFromUrl(platform.url) : null;
    if (!assetName) continue;
    const expectedSignature = typeof platform.signature === 'string'
      ? platform.signature.trim()
      : null;
    const artifactPath = resolve(root, assetName);
    const signaturePath = resolve(root, `${assetName}.sig`);
    if (!existsSync(artifactPath) || !statSync(artifactPath).isFile()) {
      errors.push(`Missing downloaded updater asset for ${target}: ${assetName}`);
    }
    if (!existsSync(signaturePath) || !statSync(signaturePath).isFile()) {
      errors.push(`Missing downloaded updater signature for ${target}: ${assetName}.sig`);
    } else if (expectedSignature && readFileSync(signaturePath, 'utf8').trim() !== expectedSignature) {
      errors.push(`Updater signature content does not match latest.json for ${target}: ${assetName}.sig`);
    }
    if (existsSync(artifactPath) && statSync(artifactPath).isFile()
      && existsSync(signaturePath) && statSync(signaturePath).isFile()) {
      assetPairs.push({ assetPath: artifactPath, signaturePath });
    }
  }

  if (assetPairs.length === UPDATER_TARGETS.length) {
    try {
      verifyMinisignAssets(assetPairs, publicKey ?? configuredUpdaterPublicKey(tauriConfigPath), manifest.version);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (checksumsPath) {
    const entries = checksumEntries(readFileSync(resolve(checksumsPath), 'utf8'));
    const expected = new Set(expectedReleaseAssetNames(manifest.version));
    for (const name of readdirSync(root)) {
      if (!expected.has(name)) errors.push(`Unexpected release asset: ${name}.`);
    }
    expected.delete('SHA256SUMS.txt');
    for (const name of entries.keys()) {
      if (!expected.has(name)) errors.push(`Unexpected checksum for ${name}.`);
    }
    for (const name of expected) {
      const path = resolve(root, name);
      if (!existsSync(path) || !statSync(path).isFile()) {
        errors.push(`Asset root does not contain ${name}.`);
      } else if (statSync(path).size === 0) {
        errors.push(`Empty release asset: ${name}.`);
      } else if (!entries.has(name)) {
        errors.push(`Checksum file does not contain ${name}.`);
      } else if (sha256(path) !== entries.get(name)) {
        errors.push(`Checksum mismatch for ${name}.`);
      } else if (name === 'latest.json' && !isDeepStrictEqual(JSON.parse(readFileSync(path, 'utf8')), manifest)) {
        errors.push('Downloaded latest.json differs from the verified manifest.');
      }
    }
  }
  return errors;
}

async function readManifest(source) {
  if (/^https?:\/\//i.test(source)) {
    if (!/^https:\/\//i.test(source)) {
      throw new Error('Remote updater manifests must use HTTPS.');
    }
    const response = await fetch(source);
    if (!response.ok) {
      throw new Error(`Unable to download updater manifest: HTTP ${response.status}.`);
    }
    return response.json();
  }
  return JSON.parse(readFileSync(resolve(source), 'utf8'));
}

function argumentValue(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function printUsage() {
  console.log('Usage: bun dev/release/verify-updater.mjs --manifest <path-or-https-url> [--channel <stable|preview>] [--asset-root <path>] [--checksums <path>] [--tauri-config <path>]');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    printUsage();
    return;
  }
  const source = argumentValue(args, '--manifest');
  if (!source) throw new Error('Argument --manifest is required.');
  const manifest = await readManifest(source);
  const channel = argumentValue(args, '--channel') ?? 'stable';
  const errors = validateUpdaterManifest(manifest, { channel });
  const assetRoot = argumentValue(args, '--asset-root');
  const checksums = argumentValue(args, '--checksums');
  if (args.includes('--asset-root') && !assetRoot) throw new Error('Argument --asset-root requires a path.');
  if (args.includes('--checksums') && (!checksums || !assetRoot)) {
    throw new Error('Checksum verification requires both --asset-root and --checksums paths.');
  }
  if (assetRoot && errors.length === 0) {
    errors.push(...verifyLocalUpdaterAssets(manifest, assetRoot, checksums, {
      tauriConfigPath: argumentValue(args, '--tauri-config') ?? DEFAULT_TAURI_CONFIG,
    }));
  }
  if (errors.length > 0) {
    console.error('Updater release verification failed:');
    errors.forEach((error) => console.error(`- ${error}`));
    process.exit(1);
  }
  console.log(`Updater release verification passed for ${channel} ${normalizedVersion(manifest.version, channel)}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
