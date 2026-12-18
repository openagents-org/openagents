import { describe, expect, it } from 'vitest';
import { readArtifactResponse, renderableType } from './artifact-body';

function videoResponse(bytes: number, chunk: number) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let sent = 0; sent < bytes; sent += chunk) controller.enqueue(new Uint8Array(Math.min(chunk, bytes - sent)));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes) } });
}

describe('readArtifactResponse', () => {
  it('reads a video into a playable blob and reports the download as it arrives', async () => {
    const seen: Array<[number, number]> = [];
    const loaded = await readArtifactResponse(videoResponse(1000, 400), {}, undefined, (received, total) => seen.push([received, total]));
    expect(seen).toEqual([[400, 1000], [800, 1000], [1000, 1000]]);
    expect(loaded?.type).toBe('video/mp4');
    expect(loaded?.size).toBe(1000);
    expect(loaded?.url).toMatch(/^blob:/);
    if (loaded?.url) URL.revokeObjectURL(loaded.url);
  });

  it('still reads the file when no progress is asked for or the size is unknown', async () => {
    const plain = await readArtifactResponse(videoResponse(300, 100), {});
    expect(plain?.size).toBe(300);
    const unsized = new Response(new Uint8Array(50), { headers: { 'content-type': 'audio/mpeg' } });
    unsized.headers.delete('content-length');
    const seen: number[] = [];
    const loaded = await readArtifactResponse(unsized, {}, undefined, (received) => seen.push(received));
    expect(loaded?.type).toBe('audio/mpeg');
    expect(loaded?.size).toBe(50);
  });

  it('plays media stored as octet-stream, naming it from the response when the viewer has no listing', async () => {
    const response = new Response(new Uint8Array(20), { headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': "attachment; filename*=UTF-8''%E9%85%8D%E9%9F%B3.mp3",
    } });
    const loaded = await readArtifactResponse(response, {});
    expect(loaded?.type).toBe('audio/mpeg');
    if (loaded?.url) URL.revokeObjectURL(loaded.url);
  });
});

describe('renderableType', () => {
  it('trusts a real type and only fills in generic ones from the extension', () => {
    expect(renderableType('video/webm', 'clip.mp4')).toBe('video/webm');
    expect(renderableType('application/octet-stream', 'clip.MOV')).toBe('video/quicktime');
    expect(renderableType('', 'report.pdf')).toBe('application/pdf');
    expect(renderableType('application/octet-stream', 'archive.zip')).toBe('application/octet-stream');
  });
});
