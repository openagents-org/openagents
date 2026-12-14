'use client';

import { useEffect, useId, useState } from 'react';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { GuestThreadError } from '@/lib/guest-thread-api';
import { AGENT_NAME_MAX, agentNameProblem, suggestAgentName } from '@/lib/jam-agents';
import type { JamDetails } from '@/lib/jam-api';
import { useT } from '@/lib/i18n';

export const INTRO_MAX_CHARS = 8000;

/**
 * The jam's title, its agent's name and the opening message, for its owner, after the jam
 * exists. Only what changed is sent. The agent keeps the handle it was created with; the new
 * name is what everyone sees and types.
 */
export function OwnerDetailsDialog({ open, onOpenChange, load, save, onSaved }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  load: () => Promise<JamDetails>;
  save: (changes: { title?: string; agent_name?: string; intro?: string }) => Promise<JamDetails>;
  onSaved?: (saved: JamDetails, changed: { title: boolean; agentName: boolean; intro: boolean }) => void;
}) {
  const t = useT();
  const id = useId();
  const [loaded, setLoaded] = useState<JamDetails | null>(null);
  const [title, setTitle] = useState('');
  const [agentName, setAgentName] = useState('');
  const [intro, setIntro] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoaded(null); setError(null);
    load().then((got) => { if (live) { setLoaded(got); setTitle(got.title); setAgentName(got.agentName); setIntro(got.intro); } })
      .catch(() => { if (live) setError(t('jamDetails.loadFailed')); });
    return () => { live = false; };
  }, [open, load, t]);

  const nameProblem = agentNameProblem(agentName);
  const suggestion = nameProblem && nameProblem !== 'empty' ? suggestAgentName(agentName) : null;
  const changed = {
    title: !!loaded && title.trim() !== loaded.title,
    agentName: !!loaded && agentName.trim() !== loaded.agentName,
    intro: !!loaded && intro.trim() !== loaded.intro.trim(),
  };
  const anyChange = changed.title || changed.agentName || changed.intro;
  const invalid = !title.trim() || !!nameProblem || intro.length > INTRO_MAX_CHARS;

  const store = async () => {
    if (!loaded || busy || invalid || !anyChange) return;
    setBusy(true); setError(null);
    try {
      const saved = await save({
        ...(changed.title ? { title: title.trim() } : {}),
        ...(changed.agentName ? { agent_name: agentName.trim() } : {}),
        ...(changed.intro ? { intro: intro.trim() } : {}),
      });
      onSaved?.(saved, changed);
      onOpenChange(false);
    } catch (e) {
      // The server says why ("another agent already has that name").
      const refused = e instanceof GuestThreadError && e.status !== null && e.status >= 400 && e.status < 500 && e.message;
      setError(refused || t('jamDetails.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-owner-details-dialog={loaded ? 'ready' : 'loading'}>
        <DialogHeader>
          <DialogTitle>{t('jamDetails.title')}</DialogTitle>
          <DialogDescription>{t('jamDetails.lead')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          {!loaded && !error ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Spinner />{t('common.loading')}</div>
          ) : loaded ? (
            <>
              <div className="grid gap-1.5">
                <Label htmlFor={id + '-title'}>{t('jamDetails.jamTitle')}</Label>
                <Input id={id + '-title'} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} disabled={busy}
                  aria-invalid={!title.trim() || undefined} data-owner-details-title="" />
                {!title.trim() && <p className="text-xs text-destructive" role="alert">{t('jamDetails.titleEmpty')}</p>}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={id + '-agent'}>{t('jamDetails.agentName')}</Label>
                <div className="flex items-center gap-2">
                  <span className="shrink-0"><AgentAvatar name={loaded.agentHandle || 'agent'} size={32} /></span>
                  <Input id={id + '-agent'} value={agentName} onChange={(e) => setAgentName(e.target.value)} maxLength={AGENT_NAME_MAX + 8} disabled={busy}
                    autoComplete="off" autoCapitalize="none" spellCheck={false} className="font-mono" aria-invalid={!!nameProblem || undefined} data-owner-details-agent="" />
                </div>
                {nameProblem ? (
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-destructive" role="alert" data-owner-details-agent-error="">
                    {nameProblem === 'empty' ? t('jamSetup.agentNameEmpty') : t(`jamAgents.name_${nameProblem}`, { max: AGENT_NAME_MAX })}
                    {suggestion && <Button type="button" variant="outline" size="xs" className="font-mono text-foreground" onClick={() => setAgentName(suggestion)}>{t('jamAgents.useSuggestion', { name: suggestion })}</Button>}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground" data-owner-details-agent-help="">
                    {changed.agentName && agentName.trim() !== loaded.agentHandle
                      ? t('jamDetails.agentNameKeeps', { name: agentName.trim(), handle: loaded.agentHandle })
                      : t('jamDetails.agentNameHelp', { name: agentName.trim() })}
                  </p>
                )}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={id + '-intro'}>{t('jamDetails.intro')}</Label>
                <Textarea id={id + '-intro'} value={intro} onChange={(e) => setIntro(e.target.value)} rows={4} disabled={busy}
                  className="max-h-[40vh] min-h-24" placeholder={t('jamDetails.introPlaceholder')} aria-invalid={intro.length > INTRO_MAX_CHARS || undefined} data-owner-details-intro="" />
                <p className={intro.length > INTRO_MAX_CHARS ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
                  {intro.length > INTRO_MAX_CHARS ? t('jamDetails.introTooLong') : t('jamDetails.introHelp')}
                </p>
              </div>
            </>
          ) : null}
          {error && <p className="text-sm text-destructive" role="alert" data-owner-details-error="">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button disabled={!loaded || !anyChange || invalid || busy} onClick={() => void store()} data-owner-details-save="">
            {busy && <Spinner data-icon="inline-start" />}{t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
