import { describe, expect, it } from 'bun:test';
import { listConfigPath, parseConfigVirtualPath } from './configVirtualScope';

describe('configVirtualScope', () => {
  it('maps user virtual documents without revealing physical paths', () => {
    expect(parseConfigVirtualPath('@config/user/settings.json')).toEqual({
      kind: 'settings',
      scope: { type: 'user' },
      path: '@config/user/settings.json',
    });
  });

  it('ignores ordinary workspace paths', () => {
    expect(parseConfigVirtualPath('src/config/settings.json')).toBeNull();
  });

  it('lists only user documents', () => {
    expect(listConfigPath('@config')).toBe('@config/user/');
    expect(() => listConfigPath('@config/projects')).toThrow('does not exist');
    expect(parseConfigVirtualPath('@config/projects/project-1/tools.json')).toBeNull();
  });
});
