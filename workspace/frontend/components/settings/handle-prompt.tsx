'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { dismissHandlePrompt, getAccountPublicProfile, saveAccountPublicProfile } from '@/lib/account-api';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { useT } from '@/lib/i18n';
import { onWorkspaceTourSeen, workspaceTourSeen } from '@/lib/workspace-tour';

const HANDLE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function profileBase(): string {
  return process.env.NEXT_PUBLIC_PROFILE_BASE_URL ||
    (typeof window !== 'undefined' && window.location.hostname === 'workspace.openagents.org' ? 'https://openagents.org' : '');
}

/**
 * One-time "choose your handle" step for accounts without a handle: shown on
 * the first visit after signup (once setup is out of the way) and once to
 * existing accounts. One click accepts the suggestion; "Not now" is
 * remembered for the account on every device. Nothing requires a handle.
 */
export function HandlePrompt({ suppressed = false, waitForTour = false }: {
  /** Setup or the welcome film is on screen. */
  suppressed?: boolean;
  /** The workspace tour is due to start by itself: let it run first. */
  waitForTour?: boolean;
}) {
  const t = useT();
  const { idToken } = useOpenAgentsAuth();
  const [tourDone, setTourDone] = useState(() => workspaceTourSeen());
  useEffect(() => onWorkspaceTourSeen(() => setTourDone(true)), []);
  // Not under automation, where a dialog would sit over the page (as with the tour).
  const automated = typeof navigator !== 'undefined' && navigator.webdriver;
  const blocked = suppressed || automated || (waitForTour && !tourDone);
  const [open, setOpen] = useState(false);
  const [suggested, setSuggested] = useState('');
  const [handle, setHandle] = useState('');
  const [editing, setEditing] = useState(false);
  const [makePublic, setMakePublic] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // Asked once per mount; a ref, so marking it does not re-run (and cancel) the request.
  const checked = useRef(false);

  // Ask the server once per session, after setup screens are gone.
  useEffect(() => {
    if (!idToken || blocked || checked.current) return;
    checked.current = true;
    let cancelled = false;
    getAccountPublicProfile(idToken).then((profile) => {
      if (cancelled || !profile.promptHandle) return;
      const suggestion = profile.suggestedHandle ?? '';
      setSuggested(suggestion);
      setHandle(suggestion);
      setEditing(!suggestion);
      setOpen(true);
    }).catch(() => { /* older backend or offline: no prompt */ });
    return () => { cancelled = true; checked.current = false; };
  }, [idToken, blocked]);

  const normalized = handle.trim().toLowerCase();
  const valid = normalized.length >= 3 && normalized.length <= 28 && HANDLE.test(normalized);
  const base = profileBase();

  const notNow = () => {
    setOpen(false);
    if (idToken) dismissHandlePrompt(idToken).catch(() => { /* asked again next session */ });
    toast(t('handlePrompt.later'));
  };

  const claim = async () => {
    if (!idToken || !valid || saving) return;
    setSaving(true);
    setError('');
    try {
      const saved = await saveAccountPublicProfile(idToken, { handle: normalized, bio: '', isPublic: makePublic });
      setOpen(false);
      toast.success(t('handlePrompt.claimed', { handle: saved.handle ?? normalized }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('handlePrompt.failed'));
      setEditing(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) notNow(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('handlePrompt.title')}</DialogTitle>
          <DialogDescription>{t('handlePrompt.description')}</DialogDescription>
        </DialogHeader>
        <form className="flex min-h-0 flex-col" onSubmit={(event) => { event.preventDefault(); void claim(); }}>
          <DialogBody className="flex flex-col gap-3">
          <label htmlFor="handle-prompt-input" className="text-sm font-medium">{t('handlePrompt.label')}</label>
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground" aria-hidden>@</span>
            <Input id="handle-prompt-input" value={handle} readOnly={!editing} disabled={saving} maxLength={28}
              autoCapitalize="none" autoComplete="off" spellCheck={false} autoFocus={editing}
              onChange={(event) => { setHandle(event.target.value); setError(''); }} aria-describedby="handle-prompt-hint" />
            {!editing && (
              <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => setEditing(true)}>{t('handlePrompt.change')}</Button>
            )}
          </div>
          <p id="handle-prompt-hint" className="text-xs text-muted-foreground">
            {base && valid ? t('handlePrompt.linkPreview', { url: `${base.replace(/\/+$/, '')}/u/${normalized}` }) : t('handlePrompt.hint')}
          </p>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={makePublic} disabled={saving} onChange={(event) => setMakePublic(event.target.checked)} />
            {t('handlePrompt.makePublic')}
          </label>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={notNow}>{t('handlePrompt.notNow')}</Button>
            <Button type="submit" disabled={!valid || saving}>
              {saving ? t('handlePrompt.saving') : !editing && normalized === suggested ? t('handlePrompt.use', { handle: normalized }) : t('handlePrompt.claim')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
