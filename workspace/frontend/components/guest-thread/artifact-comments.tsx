'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, CheckCircle2, MessageSquarePlus, Pencil, RotateCcw, Send, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { GuestThreadError } from '@/lib/guest-thread-api';
import { guestAvatarSeed, humanSeed } from '@/lib/guest-thread';
import { parseAbout } from '@/lib/jam-annotate';
import { commentsRequest, type ArtifactComment, type CommentsClient } from '@/lib/jam-comments';
import { useFormatters, useT } from '@/lib/i18n';
import { PersonAvatar } from './guest-message-row';

export interface ArtifactCommentsSetup {
  client: CommentsClient;
  /** The owner or a signed-in guest: may write. Otherwise `onSignUp` is offered. */
  canComment: boolean;
  onSignUp?: () => void;
  /** The agent a comment can be sent to, and how (posts a request in the conversation). Absent: no "Send to agent". */
  agent?: { name: string; label: string } | null;
  sendToAgent?: (text: string) => boolean;
}

const POLL_MS = 15_000;

/** How many open comments an artifact has, kept fresh while the panel is open. */
export function useArtifactComments(client: CommentsClient | undefined, artifact: string | null) {
  const [comments, setComments] = useState<ArtifactComment[]>([]);
  const [loaded, setLoaded] = useState(false);
  const key = client?.key;
  const load = useCallback(() => {
    if (!client || !artifact) return Promise.resolve();
    return client.list(artifact).then((got) => { setComments(Array.isArray(got?.comments) ? got.comments : []); setLoaded(true); }).catch(() => { setLoaded(true); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, artifact]);
  useEffect(() => {
    setComments([]); setLoaded(false);
    void load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);
  return { comments, setComments, loaded, reload: load };
}

/**
 * The comments on one artifact, for everyone in the jam: who wrote what, with edit and delete
 * for your own, resolve, and "Send to agent" as a separate step. A comment stays here whether
 * or not anyone sends it: another person can pick it up and decide what to ask.
 */
export function ArtifactComments({ artifact, setup, state, seed = null, onShow, pickArea = null }: {
  /** Desktop jam page: pointing the comment at an area of the file starts here, by the comment box. */
  pickArea?: { on: boolean; toggle: () => void } | null;
  artifact: string; setup: ArtifactCommentsSetup; state: ReturnType<typeof useArtifactComments>;
  /** A passage or area the person just selected in the artifact: the next comment is about it. */
  seed?: { text: string; nonce: number } | null;
  /** Show a comment's spot again in the artifact. */
  onShow?: (about: string) => void }) {
  const t = useT();
  const { formatDateTime } = useFormatters();
  const { client, canComment, onSignUp, agent, sendToAgent } = setup;
  const { comments, setComments, loaded, reload } = state;
  const [draft, setDraft] = useState('');
  const [about, setAbout] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [showResolved, setShowResolved] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!seed) return;
    setAbout(seed.text.slice(0, 600));
    inputRef.current?.focus();
  }, [seed]);
  const aboutNow = parseAbout(about);

  const open = useMemo(() => comments.filter((c) => !c.resolved), [comments]);
  const resolved = comments.length - open.length;
  const shown = showResolved ? comments : open;
  const fail = (e: unknown) => setError(e instanceof GuestThreadError && e.status !== null && e.status < 500 && e.message ? e.message : t('jamComments.failed'));
  const replace = (next: ArtifactComment) => setComments((prev) => prev.map((c) => (c.id === next.id ? next : c)));

  const add = async () => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true); setError(null);
    try {
      const made = await client.add(artifact, body, about.trim() || undefined);
      setComments((prev) => [...prev, made]);
      setDraft(''); setAbout('');
    } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const act = async (work: () => Promise<void>) => { setError(null); try { await work(); } catch (e) { fail(e); void reload(); } };
  const send = (list: ArtifactComment[]) => {
    if (!agent || !sendToAgent || !list.length) return;
    if (!sendToAgent(commentsRequest(agent.name, artifact, list))) return;
    setPicked(new Set());
    void act(async () => { const out = await client.markSent(list.map((c) => c.id), agent.name); out.comments.forEach(replace); });
  };
  const pickedList = open.filter((c) => picked.has(c.id));
  // One press for the usual case: everything still open that the agent hasn't been given yet.
  const unsent = open.filter((c) => !c.sentTo);

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={t('jamComments.title')} data-artifact-comments={artifact}>
      <div className="flex shrink-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">{t('jamComments.title')}</span>
        <span className="tabular-nums" data-artifact-comments-count="">{open.length}</span>
        {resolved > 0 && (
          <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => setShowResolved((v) => !v)} data-artifact-comments-resolved-toggle="">
            {t(showResolved ? 'jamComments.hideResolved' : 'jamComments.showResolved', { count: resolved })}
          </button>
        )}
        {agent && sendToAgent && canComment && pickedList.length === 0 && unsent.length > 0 && (
          <Button size="xs" className="ml-auto" onClick={() => send(unsent)} data-artifact-comments-send-open="">
            <Send data-icon="inline-start" />{t('jamComments.sendOpen', { count: unsent.length, agent: agent.label })}
          </Button>
        )}
        {agent && sendToAgent && pickedList.length > 0 && (
          <Button size="xs" className="ml-auto" onClick={() => send(pickedList)} data-artifact-comments-send-picked="">
            <Send data-icon="inline-start" />{t('jamComments.sendPicked', { count: pickedList.length, agent: agent.label })}
          </Button>
        )}
      </div>
      <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 pb-2">
        {!loaded && <li className="flex items-center gap-2 py-3 text-xs text-muted-foreground"><Spinner className="size-3.5" />{t('common.loading')}</li>}
        {loaded && shown.length === 0 && <li className="py-3 text-xs text-muted-foreground" data-artifact-comments-empty="">{t('jamComments.empty')}</li>}
        {shown.map((c) => (
          <li key={c.id} className={`rounded-lg border bg-card p-2.5 text-sm ${c.resolved ? 'opacity-60' : ''}`} data-artifact-comment={c.id} data-artifact-comment-mine={c.mine ? 'yes' : 'no'}>
            <div className="flex items-center gap-2">
              {agent && sendToAgent && !c.resolved && canComment && (
                <input type="checkbox" className="size-3.5 shrink-0" checked={picked.has(c.id)} aria-label={t('jamComments.pick', { name: c.author.name })}
                  onChange={() => setPicked((prev) => { const next = new Set(prev); if (next.has(c.id)) next.delete(c.id); else next.add(c.id); return next; })} data-artifact-comment-pick={c.id} />
              )}
              <PersonAvatar seed={c.author.kind === 'guest' && c.author.guestId ? guestAvatarSeed(c.author.guestId) : humanSeed(c.author.name)} name={c.author.name} className="size-6" />
              <span className="min-w-0 truncate text-xs font-medium" data-artifact-comment-author="">{c.mine ? t('jamComments.you', { name: c.author.name }) : c.author.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{c.createdAt ? formatDateTime(c.createdAt) : ''}{c.edited ? ` · ${t('jamComments.edited')}` : ''}</span>
            </div>
            {c.quote && (() => {
              const spot = parseAbout(c.quote);
              return (
                <blockquote className="mt-1.5 flex flex-wrap items-baseline gap-x-2 border-l-2 pl-2 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-artifact-comment-quote="" data-area={spot.area ? '' : undefined}>
                  <span className="min-w-0">{spot.text || t('jamComments.anArea')}{spot.area && spot.text ? ` · ${t('jamComments.anArea')}` : ''}</span>
                  {onShow && <button type="button" className="shrink-0 underline underline-offset-2 hover:text-foreground" onClick={() => onShow(c.quote ?? '')} data-artifact-comment-show={c.id}>{t('jamComments.show')}</button>}
                </blockquote>
              );
            })()}
            {editing?.id === c.id ? (
              <div className="mt-1.5 space-y-1.5">
                <Textarea value={editing.body} rows={3} maxLength={4000} className="text-sm" onChange={(e) => setEditing({ id: c.id, body: e.target.value })} aria-label={t('jamComments.editLabel')} />
                <div className="flex gap-1.5">
                  <Button size="xs" disabled={!editing.body.trim()} onClick={() => void act(async () => { replace(await client.edit(c.id, editing.body.trim())); setEditing(null); })} data-artifact-comment-save={c.id}>{t('common.save')}</Button>
                  <Button size="xs" variant="outline" onClick={() => setEditing(null)}>{t('common.cancel')}</Button>
                </div>
              </div>
            ) : <p className="mt-1.5 whitespace-pre-wrap [overflow-wrap:anywhere]" data-artifact-comment-body="">{c.body}</p>}
            {(c.sentTo || c.resolved) && (
              <p className="mt-1.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                {c.sentTo && <span data-artifact-comment-sent="">{t('jamComments.sentTo', { agent: c.sentTo, name: c.sentBy ?? '' })}</span>}
                {c.resolved && <span data-artifact-comment-resolved="">{t('jamComments.resolvedBy', { name: c.resolvedBy ?? '' })}</span>}
              </p>
            )}
            {canComment && editing?.id !== c.id && (
              <div className="mt-1.5 flex flex-wrap items-center gap-x-1 text-muted-foreground">
                {agent && sendToAgent && !c.resolved && (
                  <Button variant="ghost" size="xs" onClick={() => send([c])} data-artifact-comment-send={c.id}><Send data-icon="inline-start" />{t(c.sentTo ? 'jamComments.sendAgain' : 'jamComments.send', { agent: agent.label })}</Button>
                )}
                <Button variant="ghost" size="xs" onClick={() => void act(async () => replace(await client.resolve(c.id, !c.resolved)))} data-artifact-comment-resolve={c.id}>
                  {c.resolved ? <RotateCcw data-icon="inline-start" /> : <CheckCircle2 data-icon="inline-start" />}{t(c.resolved ? 'jamComments.reopen' : 'jamComments.resolve')}
                </Button>
                {c.mine && !c.resolved && <Button variant="ghost" size="xs" onClick={() => setEditing({ id: c.id, body: c.body })} data-artifact-comment-edit={c.id}><Pencil data-icon="inline-start" />{t('jamComments.edit')}</Button>}
                {c.canDelete && <Button variant="ghost" size="xs" onClick={() => void act(async () => { await client.remove(c.id); setComments((prev) => prev.filter((x) => x.id !== c.id)); })} data-artifact-comment-delete={c.id}><Trash2 data-icon="inline-start" />{t('common.delete')}</Button>}
              </div>
            )}
          </li>
        ))}
      </ul>
      {error && <p className="shrink-0 px-3 pb-1 text-xs text-destructive" role="alert" data-artifact-comments-error="">{error}</p>}
      {canComment ? (
        <form className="shrink-0 space-y-1.5 border-t p-3" onSubmit={(e) => { e.preventDefault(); void add(); }} data-artifact-comment-form="">
          <Textarea value={draft} rows={2} maxLength={4000} placeholder={t('jamComments.placeholder')} className="min-h-0 text-sm" onChange={(e) => setDraft(e.target.value)}
            ref={inputRef}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void add(); } }} aria-label={t('jamComments.placeholder')} data-artifact-comment-input="" />
          {aboutNow.area && (
            <p className="flex items-center gap-2 text-xs text-muted-foreground" data-artifact-comment-area="">
              <span className="min-w-0 flex-1 truncate">{t('jamComments.aboutArea')}{aboutNow.text ? `: ${aboutNow.text}` : ''}</span>
              <button type="button" className="shrink-0 underline underline-offset-2 hover:text-foreground" onClick={() => setAbout('')}>{t('common.remove')}</button>
            </p>
          )}
          {/* (Beside the conversation the passage has no box of its own to show in: it is said here.) */}
          {!aboutNow.area && pickArea && about.trim() && (
            <p className="flex items-center gap-2 text-xs text-muted-foreground" data-artifact-comment-quote="">
              <span className="min-w-0 flex-1 truncate">{t('jamComments.selected', { text: about.trim() })}</span>
              <button type="button" className="shrink-0 underline underline-offset-2 hover:text-foreground" onClick={() => setAbout('')}>{t('common.remove')}</button>
            </p>
          )}
          <div className="flex items-center gap-2">
            {aboutNow.area ? <span className="flex-1" /> : pickArea ? (
              <span className="flex min-w-0 flex-1">
                <button type="button" aria-pressed={pickArea.on} title={t('jamComments.selectAreaHint')} onClick={pickArea.toggle}
                  className={`truncate rounded-sm text-xs underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-violet-600/40 ${pickArea.on ? 'text-violet-700 dark:text-violet-300' : 'text-muted-foreground'}`}
                  data-artifact-select-area={pickArea.on ? 'on' : 'off'}>{t(pickArea.on ? 'jamComments.selectAreaHint' : 'jamComments.selectArea')}</button>
              </span>
            ) : (
              <input value={about} maxLength={600} onChange={(e) => setAbout(e.target.value)} placeholder={t('jamComments.aboutPlaceholder')} aria-label={t('jamComments.aboutPlaceholder')}
                className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2 text-xs" data-artifact-comment-about="" />
            )}
            <Button type="submit" size="xs" disabled={!draft.trim() || busy} data-artifact-comment-add="">
              {busy ? <Spinner data-icon="inline-start" /> : <MessageSquarePlus data-icon="inline-start" />}{t('jamComments.add')}
            </Button>
          </div>
        </form>
      ) : onSignUp ? (
        <p className="shrink-0 border-t p-3 text-xs text-muted-foreground" data-artifact-comments-sign-up="">
          {t('jamComments.signUpLead')}{' '}
          <Button variant="link" size="xs" className="h-auto p-0 text-xs" onClick={onSignUp}>{t('jamComments.signUp')}</Button>
        </p>
      ) : null}
    </section>
  );
}

/** A tick that says "sent", for callers that confirm inline. */
export const SentTick = Check;
