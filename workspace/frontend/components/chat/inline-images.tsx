'use client';

import { createContext, useContext, useEffect, useState } from 'react';

/**
 * Images a message may show inline by file name (`![chart](chart.png)`), where the page
 * holds those files and reads them with its own credentials: a jam's files, or the files
 * uploaded to a private setup draft. Without a provider, or for any other address, the
 * image stays its alt text.
 */
export interface InlineImages {
  names: ReadonlySet<string>;
  load: (name: string) => Promise<Blob>;
}

export const InlineImagesContext = createContext<InlineImages | null>(null);

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

export function isImageName(name: string): boolean {
  return IMAGE_NAME.test(name);
}

/** An SVG as a data: URL: shown by <img> (no script), never openable as a page on this origin. */
export async function svgDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return 'data:image/svg+xml;base64,' + btoa(binary);
}

function fileName(src: string | undefined): string | null {
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('/')) return null;
  try { return decodeURIComponent(src.replace(/^\.\//, '')); } catch { return null; }
}

export function InlineImage({ src, alt }: { src?: string; alt?: string }) {
  const images = useContext(InlineImagesContext);
  const name = fileName(src);
  const known = !!images && !!name && images.names.has(name) && isImageName(name);
  const load = images?.load;
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!known || !load || !name) return;
    let live = true;
    let objectUrl: string | undefined;
    setFailed(false);
    load(name).then(async (blob) => {
      if (!live) return;
      if (/\.svg$/i.test(name)) { const data = await svgDataUrl(blob); if (live) setUrl(data); return; }
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [known, load, name]);
  if (!known || failed) return <>{alt || null}</>;
  if (!url) return <span className="inline-block h-24 w-40 max-w-full animate-pulse rounded-md bg-muted align-middle" role="img" aria-label={alt || name || ''} data-inline-image="loading" />;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt={alt || ''} className="my-1 h-auto max-h-[28rem] max-w-full rounded-md border" data-inline-image={name ?? ''} onError={() => setFailed(true)} />;
}
