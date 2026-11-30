'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ExternalLink, Laptop, MessageSquarePlus, RotateCcw, Unplug } from 'lucide-react';
import { toast } from 'sonner';
import { prefillComposer } from '@/components/chat/composer-prefill';
import { draftStore } from '@/components/chat/chat-message-cache';
import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { previewFrameUrl, previewSandbox, type LivePreview as Preview, type LivePreviewStatus } from '@/lib/live-previews';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { AnnotationLayer } from './annotation-layer';

const RECHECK_MS = 15_000;

/** A running web server shown at full size in the viewer's own browser. */
/** `annotate` marks the thread's panel: it can annotate, and ask `agent` (who shared it) to bring a stopped server back. */
export function LivePreview({ id, revision = 0, annotate = false, agent, sessionId }: { id: string; revision?: number; annotate?: boolean; agent?: string | null; sessionId?: string | null }) {
  const t = useT();
  const { idToken } = useOpenAgentsAuth();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState<LivePreviewStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [showAnyway, setShowAnyway] = useState(false);
  // The page shown in the frame: the shared address, or another page on its site.
  const [current, setCurrent] = useState<string | null>(null);
  const [address, setAddress] = useState('');
  const [frameKey, setFrameKey] = useState(0);
  const lastState = useRef<LivePreviewStatus['state'] | null>(null);

  useEffect(() => {
    let active = true;
    setPreview(null); setFailed(false); setStatus(null); setShowAnyway(false); lastState.current = null;
    void workspaceApi.getLivePreview(id).then(result => {
      if (!active) return;
      setPreview(result);
      const url = previewFrameUrl(result.url);
      setCurrent(url); setAddress(url || '');
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [id, revision, idToken]);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      const result = await workspaceApi.getLivePreviewStatus(id);
      // The server came back: load it again instead of leaving the error page.
      if (lastState.current === 'down' && result.state !== 'down') setFrameKey(k => k + 1);
      lastState.current = result.state;
      setStatus(result);
    } catch {
      lastState.current = null;
      setStatus(null); // Can't tell; show the page and let the browser decide.
    } finally { setChecking(false); }
  }, [id]);

  useEffect(() => { if (preview) void check(); }, [preview, check]);
  useEffect(() => {
    if (status?.state !== 'down') return;
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void check(); }, RECHECK_MS);
    return () => clearInterval(timer);
  }, [status?.state, check]);

  if (failed) return <p role="alert" className="p-5 text-sm text-muted-foreground">{t('artifactPanel.unavailable')}</p>;
  if (!preview) return <div className="flex h-full items-center justify-center"><Spinner className="size-5" /></div>;
  const shared = previewFrameUrl(preview.url);
  if (!shared || !current) return <p role="alert" className="p-5 text-sm text-muted-foreground">{t('livePreview.invalid')}</p>;

  const reload = () => { setFrameKey(k => k + 1); void check(); };
  const go = (event: FormEvent) => {
    event.preventDefault();
    try {
      // Stay on the shared site: a path or a full address on the same origin.
      const next = previewFrameUrl(new URL(address.trim() || shared, shared).href);
      if (next && new URL(next).origin === new URL(shared).origin) { setCurrent(next); setAddress(next); setFrameKey(k => k + 1); return; }
    } catch { /* fall through */ }
    setAddress(current);
  };

  const down = status?.state === 'down';
  // A stopped server can't be opened in a new tab either: ask whoever runs it.
  const askAgain = annotate && !!sessionId;
  const askToRestart = () => {
    if (!sessionId) return;
    const ask = t('livePreview.askRestartMessage', { agent: agent ? `@${agent} ` : '', title: preview.title, id });
    const draft = draftStore[sessionId]?.trim();
    prefillComposer(draft ? `${draft}\n\n${ask}` : ask);
    toast.success(t('livePreview.askRestartAdded'));
  };
  const blocked = status?.embeddable === false && !showAnyway;
  return <div className="flex h-full min-h-0 flex-col">
    <form onSubmit={go} className="flex shrink-0 items-center gap-1.5 border-b p-2">
      <Button type="button" variant="ghost" size="icon-sm" aria-label={t('livePreview.reload')} title={t('livePreview.reload')} onClick={reload} disabled={checking}>
        {checking ? <Spinner /> : <RotateCcw />}
      </Button>
      <Input value={address} onChange={event => setAddress(event.target.value)} aria-label={t('livePreview.address')} spellCheck={false} className="h-7 min-w-0 flex-1 font-mono text-xs" />
      <Button variant="ghost" size="icon-sm" asChild>
        <a href={current} target="_blank" rel="noopener noreferrer" aria-label={t('livePreview.openTab')} title={t('livePreview.openTab')}><ExternalLink /></a>
      </Button>
    </form>
    {status?.state === 'local' && <p className="flex shrink-0 items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"><Laptop className="size-3.5 shrink-0" />{t('livePreview.localHint')}</p>}
    {down || blocked ? <Empty className="flex-1">
      <EmptyHeader>
        <EmptyMedia variant="icon">{down ? <Unplug /> : <ExternalLink />}</EmptyMedia>
        <EmptyTitle>{t(down ? 'livePreview.down' : 'livePreview.blocked')}</EmptyTitle>
        <EmptyDescription>{t(down ? 'livePreview.downHint' : 'livePreview.blockedHint')}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center gap-2">
        {down
          ? <Button size="sm" variant="outline" onClick={() => void check()} disabled={checking}>{checking ? <Spinner /> : <RotateCcw />}{t('livePreview.retry')}</Button>
          : <Button size="sm" variant="outline" onClick={() => setShowAnyway(true)}>{t('livePreview.showAnyway')}</Button>}
        {down && askAgain
          ? <Button size="sm" onClick={askToRestart}><MessageSquarePlus />{agent ? t('livePreview.askRestart', { agent }) : t('livePreview.askRestartAnyone')}</Button>
          : <Button size="sm" asChild><a href={current} target="_blank" rel="noopener noreferrer"><ExternalLink />{t('livePreview.openTab')}</a></Button>}
      </EmptyContent>
    </Empty> : (() => { const frame = <iframe
      key={`${current}:${frameKey}`}
      src={current}
      title={t('livePreview.frame', { url: current })}
      sandbox={previewSandbox(current)}
      allow="clipboard-write; fullscreen"
      referrerPolicy="no-referrer"
      className="min-h-0 w-full flex-1 border-0 bg-white"
      data-live-preview=""
    />;
      return annotate ? <AnnotationLayer fileId={id} title={preview.title} url={current}>{frame}</AnnotationLayer> : frame; })()}
  </div>;
}
