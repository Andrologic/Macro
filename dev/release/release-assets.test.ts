import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectReleaseAssets, expectedReleaseAssetNames } from './release-assets.mjs';

const artifacts = [
  'macos/dmg/Macro.dmg', 'macos/macos/Macro.app.tar.gz', 'macos/macos/Macro.app.tar.gz.sig',
  'windows-x64/Macro x64.exe', 'windows-x64/Macro x64.exe.sig',
  'windows-arm64/Macro ARM64.exe', 'windows-arm64/Macro ARM64.exe.sig',
  'linux/appimage/Macro.AppImage', 'linux/appimage/Macro.AppImage.sig',
  'linux/deb/Macro.deb', 'linux/rpm/Macro.rpm',
];

test.each(['release', 'preview'])('collects only complete, unambiguous %s builds', (prefix) => {
  const root = mkdtempSync(join(tmpdir(), 'macro-collect-'));
  const output = join(root, 'assets');
  const version = prefix === 'release' ? '0.2.0' : '0.2.0-rc.1';
  const collect = () => collectReleaseAssets(prefix, version, root, output);
  const write = (name: string, data = name) => {
    const path = join(root, `${prefix}-${name}`);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, data);
    return path;
  };
  try {
    for (const name of artifacts.slice(0, -1)) write(name);
    expect(collect).toThrow('found 0');
    write('linux/rpm/Macro.rpm', '');
    expect(collect).toThrow('Empty release asset');
    write('linux/rpm/Macro.rpm');
    const duplicate = write('windows-x64/old.exe');
    expect(collect).toThrow('found 2');
    rmSync(duplicate);
    rmSync(join(root, `${prefix}-windows-x64/Macro x64.exe.sig`));
    const wrong = write('windows-x64/old.exe.sig');
    expect(collect).toThrow('Signature does not belong');
    rmSync(wrong);
    write('windows-x64/Macro x64.exe.sig');
    expect(existsSync(output)).toBeFalse();
    collect();
    expect(readdirSync(output).sort()).toEqual(expectedReleaseAssetNames(version).slice(0, -2).sort());
    expect(readFileSync(join(output, `Macro_${version}_Windows_ARM64_setup.exe`), 'utf8'))
      .toBe('windows-arm64/Macro ARM64.exe');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
