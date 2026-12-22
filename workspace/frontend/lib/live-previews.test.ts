import { describe, expect, it } from 'vitest';
import { previewFrameUrl, previewSandbox } from './live-previews';
import { projectDisplayName } from './web-projects';

describe('live previews', () => {
  it('only frames https or this machine', () => {
    expect(previewFrameUrl('https://x.trycloudflare.com/a?b=1')).toBe('https://x.trycloudflare.com/a?b=1');
    expect(previewFrameUrl('http://localhost:3000/')).toBe('http://localhost:3000/');
    expect(previewFrameUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/');
    for (const bad of ['http://example.com/', 'javascript:alert(1)', 'data:text/html,hi', 'https://u:p@x.test/', 'not a url', ''])
      expect(previewFrameUrl(bad)).toBeNull();
  });
  it('never gives a same-origin page its origin inside the frame', () => {
    expect(previewSandbox('https://x.trycloudflare.com/', 'https://workspace.openagents.org')).toContain('allow-same-origin');
    expect(previewSandbox('https://workspace.openagents.org/evil', 'https://workspace.openagents.org')).not.toContain('allow-same-origin');
    expect(previewSandbox('https://workspace.openagents.org/evil', 'https://workspace.openagents.org')).toContain('allow-scripts');
  });
  it('shows the title without the storage suffix', () => {
    expect(projectDisplayName('Signup preview.livepreview.json', 'application/vnd.openagents.live-preview+json')).toBe('Signup preview');
  });
});

describe('live preview tiles', () => {
  it('badge the type, not the storage format', async () => {
    const { getFileExtensionLabel, getFileTypeMeta } = await import('@/components/files/file-types');
    expect(getFileExtensionLabel('Signup preview.livepreview.json')).toBe('LIVE');
    expect(getFileTypeMeta('application/vnd.openagents.live-preview+json', 'Signup preview.livepreview.json').labelKey).toBe('livePreview.kind');
  });
});

describe('open a web page', () => {
  it('turns what someone typed into an address the panel can show', async () => {
    const { typedPageUrl } = await import('./live-previews');
    expect(typedPageUrl('example.com')).toBe('https://example.com/');
    expect(typedPageUrl('  https://x.trycloudflare.com/blog ')).toBe('https://x.trycloudflare.com/blog');
    expect(typedPageUrl('localhost:3000')).toBe('http://localhost:3000/');
    for (const bad of ['', 'hello', 'not a url', 'http://example.com', 'javascript:alert(1)', 'ftp://x.test/']) expect(typedPageUrl(bad)).toBeNull();
  });
});
