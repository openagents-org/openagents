'use client';

import { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { GuestThreadError } from '@/lib/guest-thread-api';
import type { JamKnowledge } from '@/lib/jam-api';
import { useFormatters, useT } from '@/lib/i18n';

export const KNOWLEDGE_MAX_CHARS = 100_000;

/**
 * The knowledge summary saved for the jam's agent, for its owner alone: read it, edit it,
 * or delete it. A cloud copy is rebuilt from the new text; for an agent on the owner's
 * computer it is what a copy would start from after "Move to cloud".
 */
export function OwnerKnowledgeDialog({ open, onOpenChange, agentName, load, save, restore, onSaved }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentName: string;
  load: () => Promise<JamKnowledge>;
  save: (knowledge: string) => Promise<JamKnowledge>;
  /** Go back to the version from before an agent's last update (offered while one is kept). */
  restore?: () => Promise<JamKnowledge>;
  onSaved?: (saved: JamKnowledge) => void;
}) {
  const t = useT();
  const { formatDate } = useFormatters();
  const [loaded, setLoaded] = useState<JamKnowledge | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<'save' | 'delete' | 'restore' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoaded(null); setError(null); setConfirmDelete(false);
    load().then((got) => { if (live) { setLoaded(got); setText(got.knowledge); } })
      .catch(() => { if (live) setError(t('jamKnowledge.loadFailed')); });
    return () => { live = false; };
  }, [open, load, t]);

  const cloud = loaded?.mode === 'cloud';
  const changed = !!loaded && text !== loaded.knowledge;
  const tooLong = text.length > KNOWLEDGE_MAX_CHARS;
  const store = async (kind: 'save' | 'delete', value: string) => {
    setBusy(kind); setError(null);
    try {
      const saved = await save(value);
      onSaved?.(saved);
      onOpenChange(false);
    } catch (e) {
      // The server says why ("the copy is being checked", "too long").
      const refused = e instanceof GuestThreadError && e.status !== null && e.status >= 400 && e.status < 500 && e.message;
      setError(refused || t('jamKnowledge.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-owner-knowledge-dialog={loaded?.mode ?? 'loading'}>
        <DialogHeader>
          <DialogTitle>{t('jamKnowledge.title')}</DialogTitle>
          <DialogDescription>{t(cloud ? 'jamKnowledge.leadCloud' : 'jamKnowledge.leadLocal', { agent: agentName })}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <p className="flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{t('jamKnowledge.private', { agent: agentName })}</span>
          </p>
          {!loaded && !error ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Spinner />{t('common.loading')}</div>
          ) : loaded ? (
            <>
              <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={14} disabled={!!busy}
                className="max-h-[50vh] min-h-48 font-mono text-xs leading-relaxed" placeholder={t('jamKnowledge.placeholder')}
                aria-label={t('jamKnowledge.title')} aria-invalid={tooLong || undefined} data-owner-knowledge-text="" />
              {tooLong && <p className="text-xs text-destructive" role="alert">{t('jamKnowledge.tooLong')}</p>}
              {cloud && changed && <p className="text-xs text-muted-foreground" data-owner-knowledge-rebuild="">{t(loaded.status === 'off' ? 'jamKnowledge.rebuildWhenOn' : 'jamKnowledge.rebuild', { agent: agentName })}</p>}
            </>
          ) : null}
          {loaded?.previousAt && restore && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" data-owner-knowledge-previous="">
              <span>{t('jamAdd.restoreHint', { date: formatDate(loaded.previousAt) })}</span>
              <button type="button" className="underline underline-offset-2 hover:text-foreground" disabled={!!busy} data-owner-knowledge-restore=""
                onClick={() => {
                  setBusy('restore'); setError(null);
                  restore().then((back) => { setLoaded(back); setText(back.knowledge); onSaved?.(back); })
                    .catch(() => setError(t('jamAdd.restoreFailed'))).finally(() => setBusy(null));
                }}>{t('jamAdd.restore')}</button>
            </p>
          )}
          {error && <p className="text-sm text-destructive" role="alert" data-owner-knowledge-error="">{error}</p>}
        </DialogBody>
        <DialogFooter className="sm:justify-between">
          {loaded && loaded.knowledge.trim() ? (
            confirmDelete ? (
              <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {t(cloud ? 'jamKnowledge.deleteAskCloud' : 'jamKnowledge.deleteAsk', { agent: agentName })}
                <Button size="sm" variant="destructive" disabled={!!busy} onClick={() => void store('delete', '')} data-owner-knowledge-delete-confirm="">
                  {busy === 'delete' && <Spinner data-icon="inline-start" />}{t('common.delete')}
                </Button>
                <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setConfirmDelete(false)}>{t('common.cancel')}</Button>
              </span>
            ) : (
              <Button variant="ghost" className="text-destructive hover:text-destructive" disabled={!!busy} onClick={() => setConfirmDelete(true)} data-owner-knowledge-delete="">{t('common.delete')}</Button>
            )
          ) : <span />}
          <span className="flex gap-2">
            <Button variant="outline" disabled={!!busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
            <Button disabled={!changed || tooLong || !!busy} onClick={() => void store('save', text)} data-owner-knowledge-save="">
              {busy === 'save' && <Spinner data-icon="inline-start" />}{t('common.save')}
            </Button>
          </span>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
