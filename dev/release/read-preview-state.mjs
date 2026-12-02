#!/usr/bin/env bun

import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function argumentValue(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function runGh(args) {
  const result = spawnSync('gh', args, { encoding: null });
  return {
    status: result.status,
    stdout: result.stdout ? Buffer.from(result.stdout) : Buffer.alloc(0),
    stderr: result.stderr ? Buffer.from(result.stderr).toString('utf8') : '',
  };
}

export function isMissingPreviewReleaseError(stderr) {
  return /HTTP 404\b/i.test(String(stderr ?? ''));
}

export function checkStablePrerequisite({ repository, executeGh = runGh }) {
  const result = executeGh(['api', `repos/${repository}/releases/tags/v0.1.1`]);
  if (result.status !== 0) {
    if (isMissingPreviewReleaseError(result.stderr)) return false;
    throw new Error(`Unable to read stable v0.1.1: ${result.stderr.trim()}`);
  }
  const release = JSON.parse(result.stdout.toString('utf8'));
  if (release?.draft !== false || release.prerelease !== false) {
    throw new Error('v0.1.1 must be a published stable release before previews can start.');
  }
  return true;
}

export function readPreviewState({ repository, allowMissing = false, allowIncomplete = false, executeGh = runGh }) {
  const endpoint = `repos/${repository}/releases/tags/preview`;
  const releaseResult = executeGh(['api', endpoint]);
  if (releaseResult.status !== 0) {
    if (allowMissing && isMissingPreviewReleaseError(releaseResult.stderr)) return null;
    throw new Error(`Unable to read the remote Preview release state: ${releaseResult.stderr.trim()}`);
  }

  let release;
  try {
    release = JSON.parse(releaseResult.stdout.toString('utf8'));
  } catch (error) {
    throw new Error(`Remote Preview release metadata is invalid: ${error instanceof Error ? error.message : error}`);
  }
  const latestAsset = release.assets?.find((asset) => asset?.name === 'latest.json' && asset.state !== 'starter');
  if (!latestAsset?.id) {
    if (allowIncomplete && !latestAsset) return { release, manifest: null };
    throw new Error('Remote Preview release exists but latest.json is missing.');
  }
  const manifestResult = executeGh([
    'api',
    `repos/${repository}/releases/assets/${latestAsset.id}`,
    '--header',
    'Accept: application/octet-stream',
  ]);
  if (manifestResult.status !== 0) {
    throw new Error(`Unable to read the remote Preview latest.json: ${manifestResult.stderr.trim()}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestResult.stdout.toString('utf8'));
  } catch (error) {
    throw new Error(`Remote Preview latest.json is invalid: ${error instanceof Error ? error.message : error}`);
  }
  return { release, manifest };
}

function main() {
  const args = process.argv.slice(2);
  const repository = argumentValue(args, '--repository');
  const output = argumentValue(args, '--output');
  if (!repository || !output) {
    throw new Error('Usage: read-preview-state.mjs --repository <owner/name> --output <path> [--allow-missing] [--allow-incomplete] [--stable-prerequisite]');
  }
  const state = args.includes('--stable-prerequisite')
    ? checkStablePrerequisite({ repository })
    : readPreviewState({ repository, allowMissing: args.includes('--allow-missing'), allowIncomplete: args.includes('--allow-incomplete') });
  writeFileSync(output, `${JSON.stringify(state)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
