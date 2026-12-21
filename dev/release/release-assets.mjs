import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { validateVersion } from './updater-manifest.mjs';

// Both workflows upload the same package formats under different artifact prefixes.
const packages = [
  { runner: 'macos', extension: '.dmg', suffix: 'macOS_universal.dmg' },
  { runner: 'macos', extension: '.app.tar.gz', suffix: 'macOS_universal.app.tar.gz', targets: ['darwin-x86_64', 'darwin-aarch64'] },
  { runner: 'windows-x64', extension: '.exe', suffix: 'Windows_x64_setup.exe', targets: ['windows-x86_64'] },
  { runner: 'windows-arm64', extension: '.exe', suffix: 'Windows_ARM64_setup.exe', targets: ['windows-aarch64'] },
  { runner: 'linux', extension: '.AppImage', suffix: 'Linux_x64.AppImage', targets: ['linux-x86_64'] },
  { runner: 'linux', extension: '.deb', suffix: 'Linux_x64.deb' },
  { runner: 'linux', extension: '.rpm', suffix: 'Linux_x64.rpm' },
];

export function updaterAssetName(version, target) {
  const pkg = packages.find(({ targets }) => targets?.includes(target));
  if (!pkg) throw new Error(`Unknown updater target: ${target}`);
  return `Macro_${version}_${pkg.suffix}`;
}

export function expectedReleaseAssetNames(version) {
  const names = packages.flatMap(({ suffix, targets }) => {
    const name = `Macro_${version}_${suffix}`;
    return targets ? [name, `${name}.sig`] : [name];
  });
  return [...names, 'latest.json', 'SHA256SUMS.txt'];
}

export function collectReleaseAssets(prefix, version, input, output) {
  if (!['release', 'preview'].includes(prefix) || validateVersion(version, prefix === 'release' ? 'stable' : 'preview') !== version) {
    throw new Error('Invalid release artifact prefix or version.');
  }
  const copies = [];
  for (const { runner, extension, suffix, targets } of packages) {
    const directory = join(input, `${prefix}-${runner}`);
    const files = readdirSync(directory, { recursive: true });
    const uniqueFile = (ending) => {
      const matches = files.filter(name => name.endsWith(ending) && statSync(join(directory, name)).isFile());
      if (matches.length !== 1) {
        throw new Error(`Expected exactly one ${ending} file in ${directory}, found ${matches.length}.`);
      }
      const path = join(directory, matches[0]);
      if (statSync(path).size === 0) throw new Error(`Empty release asset: ${path}`);
      return path;
    };
    const source = uniqueFile(extension);
    const destination = join(output, `Macro_${version}_${suffix}`);
    copies.push([source, destination]);
    if (targets) {
      const signature = uniqueFile(`${extension}.sig`);
      if (signature !== `${source}.sig`) throw new Error(`Signature does not belong to ${source}.`);
      copies.push([signature, `${destination}.sig`]);
    }
  }
  mkdirSync(output);
  for (const [source, destination] of copies) copyFileSync(source, destination);
}

if (import.meta.main) {
  collectReleaseAssets(process.argv[2], process.argv[3], 'downloaded-artifacts', 'release-assets');
}
