import { describe, expect, it } from 'vitest';
import { fitWithin, workspaceLogoUrl } from './workspace-logo';

describe('workspace logo', () => {
  it('has no address when the workspace has no logo of its own', () => {
    expect(workspaceLogoUrl(null)).toBeNull();
    expect(workspaceLogoUrl({ workspaceId: 'w1', settings: {} })).toBeNull();
  });

  it('builds the picture address from the version the server gave', () => {
    const version = 'a'.repeat(32);
    expect(workspaceLogoUrl({ workspaceId: 'w1', settings: { logo: version } })).toMatch(new RegExp(`/v1/workspaces/w1/logo/${version}$`));
  });

  it('ignores a version that is not what the server makes', () => {
    for (const logo of ['../x', 'https://evil.example/a.png', 7, { v: 'a' }]) {
      expect(workspaceLogoUrl({ workspaceId: 'w1', settings: { logo } })).toBeNull();
    }
  });

  it('shrinks a large picture to 256 on its longest side and keeps its shape', () => {
    expect(fitWithin(1024, 512)).toEqual({ width: 256, height: 128 });
    expect(fitWithin(300, 1200)).toEqual({ width: 64, height: 256 });
  });

  it('never enlarges a small picture, and never returns an empty size for a thin one', () => {
    expect(fitWithin(40, 20)).toEqual({ width: 40, height: 20 });
    expect(fitWithin(4000, 2)).toEqual({ width: 256, height: 1 });
    expect(fitWithin(0, 10)).toEqual({ width: 0, height: 0 });
  });
});
