'use client';
import { useEffect, useRef, useState, type ImgHTMLAttributes } from 'react';
import { RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useFileObjectUrl } from '@/hooks/use-file-object-url';
import { retryableFileLoad, type FileLoadFailure } from '@/lib/file-load-failure';
import { useT, type MessageKey } from '@/lib/i18n';

const FAILURE_TEXT: Record<FileLoadFailure, MessageKey> = {
  offline: 'files.imageOffline',
  timeout: 'files.imageTimeout',
  denied: 'files.imageDenied',
  missing: 'files.imageMissing',
  rejected: 'files.loadFailed',
  server: 'files.imageServer',
  decode: 'files.imageDecode',
  unknown: 'files.loadFailed',
};

/**
 * `deferUntilVisible` holds the download until the placeholder nears the
 * viewport — `loading="lazy"` only defers the <img>, which comes after the
 * fetch, so a grid of thumbnails would otherwise download every image at once.
 *
 * A failed image says why, as far as the browser can tell, and a passing
 * failure (offline, timeout, server) offers Retry for this image alone. A
 * refused or missing file is never fetched again on its own.
 */
export function AuthenticatedImage({ fileId, deferUntilVisible = false, thumbnail = false, onUnavailable, ...props }: ImgHTMLAttributes<HTMLImageElement> & { fileId: string; deferUntilVisible?: boolean; thumbnail?: boolean; onUnavailable?: () => void }) {
  const [visible, setVisible] = useState(!deferUntilVisible);
  const placeholder = useRef<HTMLSpanElement>(null);
  const { url, failed, reason, retry } = useFileObjectUrl(fileId, { enabled: visible, thumbnail });
  // The bytes arrived but are not an image the browser can draw.
  const [undecodable, setUndecodable] = useState<string | null>(null);
  const t = useT();
  useEffect(() => { if (failed) onUnavailable?.(); }, [failed, onUnavailable]);
  // Back online: try the images that failed for want of a network.
  useEffect(() => {
    if (!failed || reason !== 'offline') return;
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [failed, reason, retry]);
  useEffect(() => {
    const el = placeholder.current;
    if (visible || !el) return;
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: '300px 0px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, url]);
  if (failed || (url && undecodable === url)) {
    const cause = failed ? reason ?? 'unknown' : 'decode';
    return (
      <span className="inline-flex flex-wrap items-center gap-1 p-3 text-xs text-muted-foreground" role="status" data-image-failure={cause}>
        {t(FAILURE_TEXT[cause])}
        {failed && retryableFileLoad(reason) && (
          <Button variant="link" size="xs" className="h-auto px-0" onClick={(e) => { e.stopPropagation(); retry(); }}>
            <RotateCw data-icon="inline-start" />{t('files.retryLoad')}
          </Button>
        )}
      </span>
    );
  }
  if (!url) return <span ref={placeholder} className="block h-20 w-32 animate-pulse rounded bg-muted" aria-label={t('common.loading')} />;
  return <img {...props} src={url} onError={(e) => { setUndecodable(url); onUnavailable?.(); props.onError?.(e); }} />;
}
