import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  comparePreviewVersions,
  decidePreviewPublication,
  decidePreviewState,
  expectedPreviewAssetNames,
  assertCandidateAssetsUnused,
  readPublishedPreviewState,
  sourceShaFromReleaseBody,
} from './preview-policy.mjs';
import { checkStablePrerequisite, isMissingPreviewReleaseError, readPreviewState } from './read-preview-state.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function validManifest(version: string) {
  const assets = new Map([
    ['windows-x86_64', `Macro_${version}_Windows_x64_setup.exe`],
    ['windows-aarch64', `Macro_${version}_Windows_ARM64_setup.exe`],
    ['linux-x86_64', `Macro_${version}_Linux_x64.AppImage`],
    ['darwin-x86_64', `Macro_${version}_macOS_universal.app.tar.gz`],
    ['darwin-aarch64', `Macro_${version}_macOS_universal.app.tar.gz`],
  ]);
  return {
    version,
    notes: 'Preview',
    pub_date: '2026-09-16T10:20:30Z',
    platforms: Object.fromEntries([...assets].map(([target, name]) => [target, {
      signature: 'signature',
      url: `https://github.com/Andrologic/Macro/releases/download/preview/${name}`,
    }])),
  };
}

const notes = (version: string, sha = SHA_A) =>
  `Macro ${version} is a validated rc build from main.\n<!-- source-sha:${sha} -->`;

describe('preview publication policy', () => {
  test('orders nightly builds before RCs and compares their sequence numbers', () => {
    expect(comparePreviewVersions('0.2.0-nightly.20260916.42', '0.2.0-nightly.20260916.43')).toBe(-1);
    expect(comparePreviewVersions('0.2.0-nightly.20260917.1', '0.2.0-rc.1')).toBe(-1);
    expect(comparePreviewVersions('0.2.0-rc.2', '0.2.0-rc.1')).toBe(1);
    expect(comparePreviewVersions('0.2.0-rc.999999999999999999999999', '0.2.0-rc.2')).toBe(1);
  });

  test('allows the first preview and requires later candidates to increase', () => {
    expect(decidePreviewPublication({
      candidateVersion: '0.2.0-rc.1',
      sourceSha: SHA_A,
      published: null,
    }).publish).toBe(true);
    expect(() => decidePreviewPublication({
      candidateVersion: '0.2.0-nightly.20260917.1',
      sourceSha: SHA_A,
      published: { version: '0.2.0-rc.1', sourceSha: SHA_A },
    })).toThrow('must be greater');
  });

  test('skips an exact retry but rejects reuse from another SHA', () => {
    const published = { version: '0.2.0-rc.1', sourceSha: SHA_A };
    expect(decidePreviewPublication({
      candidateVersion: published.version,
      sourceSha: SHA_A,
      published,
    }).publish).toBe(false);
    expect(() => decidePreviewPublication({
      candidateVersion: published.version,
      sourceSha: SHA_B,
      published,
    })).toThrow('another commit');
  });

  test.each(['main', 'develop'])('reads published Preview state from %s', (branch) => {
    const assets = expectedPreviewAssetNames('0.2.0-rc.1').map((name) => ({ name }));
    expect(readPublishedPreviewState({
      release: { body: `Macro 0.2.0-rc.1 is a validated rc build from ${branch}.\n<!-- source-sha:${SHA_A} -->`, assets },
      manifest: validManifest('0.2.0-rc.1'),
    })).toEqual({ version: '0.2.0-rc.1', sourceSha: SHA_A, assetNames: assets.map(({ name }) => name) });
  });

  test('requires a complete remote state when a Preview release exists', () => {
    const assets = expectedPreviewAssetNames('0.2.0-rc.1').map((name) => ({ name }));
    expect(() => readPublishedPreviewState({
      release: { body: `Macro 0.2.0-rc.1 is a validated rc build from develop.\n<!-- source-sha missing -->`, assets },
      manifest: validManifest('0.2.0-rc.1'),
    })).toThrow('source SHA');
    expect(() => readPublishedPreviewState({
      release: { body: `<!-- source-sha:${SHA_A} -->`, assets },
      manifest: null,
    })).toThrow('latest.json');
    expect(() => readPublishedPreviewState({
      release: { body: `Macro 0.2.0-rc.1 is a validated rc build from develop.\n<!-- source-sha:${SHA_A} -->`, assets },
      manifest: validManifest('0.2.0-rc.2'),
    })).toThrow('does not match');
    expect(sourceShaFromReleaseBody(`<!-- source-sha:${SHA_A} -->`)).toBe(SHA_A);
  });

  test('protects versioned assets left by a partial newer publication', () => {
    expect(() => assertCandidateAssetsUnused('0.2.0-rc.2', [
      'Macro_0.2.0-rc.2_Linux_x64.deb',
    ])).toThrow('already exist and are protected');
  });

  test('resumes first or interrupted Preview publication and permits later versions', () => {
    const candidateVersion = '0.2.0-rc.2';
    const files = expectedPreviewAssetNames(candidateVersion);
    const mac = files[1];
    const linux = files.find(name => name.endsWith('.AppImage'))!;
    const assets = [mac, `${mac}.sig`, linux].map(name => ({ name, state: 'uploaded' }));
    const release = { body: notes(candidateVersion), assets };
    for (const manifest of [null, validManifest('0.2.0-rc.1')]) {
      const state = { release, manifest };
      expect(decidePreviewState({ candidateVersion, sourceSha: SHA_A, state })).toMatchObject({
        publish: true, resume: true, assetRecovery: { reuse: [mac, `${mac}.sig`], replace: [linux] },
      });
      expect(() => decidePreviewState({ candidateVersion, sourceSha: SHA_B, state })).toThrow('another commit');
      expect(decidePreviewState({ candidateVersion: '0.2.0-rc.3', sourceSha: SHA_B, state })).toMatchObject({ publish: true });
    }
    expect(decidePreviewState({ candidateVersion, sourceSha: SHA_A, state: { release, manifest: validManifest(candidateVersion) } }))
      .toMatchObject({ assetRecovery: { reuse: [mac, `${mac}.sig`, linux], replace: [] } });
  });

  test('advances the channel for a complete exact release without publishing its assets again', () => {
    const candidateVersion = '0.2.0-rc.2';
    const state = {
      release: { body: notes(candidateVersion), assets: expectedPreviewAssetNames(candidateVersion).map(name => ({ name, state: 'uploaded' })) },
      manifest: validManifest(candidateVersion),
    };
    expect(decidePreviewState({ candidateVersion, sourceSha: SHA_A, state })).toMatchObject({ publish: false, advance: true });
    expect(() => decidePreviewState({ candidateVersion: '0.2.0-rc.1', sourceSha: SHA_A, state })).toThrow('must be greater');
  });

  test('pins the source and date across reruns and keeps the channel repair reachable', () => {
    const workflow = readFileSync(join(import.meta.dir, '../../.github/workflows/preview.yml'), 'utf8');
    expect(workflow).toContain('ref: ${{ github.sha }}');
    expect(workflow).toContain('test "$SOURCE_SHA" = "$GITHUB_SHA"');
    expect(workflow).toContain('actions/runs/${GITHUB_RUN_ID}" --jq \'.created_at\'');
    expect(workflow).toContain('needs.validate.outputs.advance == \'true\' && needs.build.result == \'skipped\'');
    expect(workflow).toContain('gh release upload preview "${VERSIONED_ASSETS[@]}"');
    expect(workflow.indexOf('gh release upload preview release-assets/SHA256SUMS.txt --clobber'))
      .toBeLessThan(workflow.indexOf('gh release upload preview release-assets/latest.json --clobber'));
    expect(workflow).toContain("grep -q '^advance=true$' /tmp/preview-channel-policy");
    expect(workflow).not.toContain('gh release upload preview release-assets/* --clobber');
  });

  test('exposes an interrupted first release only when the caller can resume it', () => {
    const release = { body: notes('0.2.0-rc.1'), assets: [{ name: 'latest.json', id: 1, state: 'starter' }] };
    const executeGh = () => ({ status: 0, stdout: Buffer.from(JSON.stringify(release)), stderr: '' });
    expect(readPreviewState({ repository: 'Andrologic/Macro', allowIncomplete: true, executeGh })).toEqual({ release, manifest: null });
    expect(() => readPreviewState({ repository: 'Andrologic/Macro', executeGh })).toThrow('latest.json is missing');
  });

  test('skips Preview only when the Stable prerequisite has a confirmed 404', () => {
    const read = (status: number, stderr = '', release: object = {}) => checkStablePrerequisite({
      repository: 'Andrologic/Macro',
      executeGh: () => ({ status, stderr, stdout: Buffer.from(JSON.stringify(release)) }),
    });
    expect(read(0, '', { draft: false, prerelease: false })).toBe(true);
    expect(read(1, 'HTTP 404')).toBe(false);
    expect(() => read(0, '', { draft: false, prerelease: true })).toThrow('published stable release');
    expect(() => read(1, 'HTTP 503')).toThrow('Unable to read');
    expect(() => read(1, 'network unreachable')).toThrow('Unable to read');
  });

  test('only treats an explicit remote 404 as an absent first release', () => {
    expect(isMissingPreviewReleaseError('gh: Not Found (HTTP 404)')).toBe(true);
    expect(isMissingPreviewReleaseError('gh: API request failed: HTTP 500')).toBe(false);
    expect(isMissingPreviewReleaseError('dial tcp: network is unreachable')).toBe(false);
  });

  test('allows a missing first Preview release but refuses remote API failures', () => {
    const missing = () => ({ status: 1, stdout: Buffer.alloc(0), stderr: 'HTTP 404: Not Found' });
    expect(readPreviewState({
      repository: 'Andrologic/Macro',
      allowMissing: true,
      executeGh: missing,
    })).toBeNull();

    for (const stderr of ['HTTP 500: Internal Server Error', 'HTTP 401: Bad credentials']) {
      expect(() => readPreviewState({
        repository: 'Andrologic/Macro',
        allowMissing: true,
        executeGh: () => ({ status: 1, stdout: Buffer.alloc(0), stderr }),
      })).toThrow('Unable to read the remote Preview release state');
    }
  });

  test('refuses an existing release without a readable latest.json', () => {
    const release = {
      status: 0,
      stdout: Buffer.from(JSON.stringify({ assets: [] })),
      stderr: '',
    };
    expect(() => readPreviewState({
      repository: 'Andrologic/Macro',
      executeGh: () => release,
    })).toThrow('latest.json is missing');

    let call = 0;
    expect(() => readPreviewState({
      repository: 'Andrologic/Macro',
      executeGh: () => {
        call += 1;
        return call === 1
          ? {
            status: 0,
            stdout: Buffer.from(JSON.stringify({ assets: [{ name: 'latest.json', id: 42 }] })),
            stderr: '',
          }
          : { status: 0, stdout: Buffer.from('{ malformed'), stderr: '' };
      },
    })).toThrow('latest.json is invalid');
  });
});
