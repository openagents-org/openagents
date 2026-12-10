'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CircleCheck, Copy, Laptop, MessagesSquare, Power, RefreshCw } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Spinner } from '@/components/ui/spinner';
import { GuestThreadError } from '@/lib/guest-thread-api';
import { useT } from '@/lib/i18n';
import { POLL_MS, fetchAgentCodeStatus, pairingSentence, pairingStage, type AgentCode, type AgentCodeStatus } from '@/lib/jam-pairing';

/**
 * Connect an agent to a jam without a form: what it means in three lines, one
 * sentence (with a pairing code) to paste into a coding agent, then the page
 * waits and says "Connected as @name". A guest brings their own agent with
 * it; the owner connects the jam's agent from any of their computers.
 */
export function ConnectAgentDialog({ open, onOpenChange, ...panel }: ConnectAgentProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const [stage, setStage] = useState<ConnectStage>('loading');
  const owner = panel.viewer === 'owner';
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-connect-agent-dialog={panel.viewer}>
        <DialogHeader>
          <DialogTitle>{owner ? t('jamConnect.ownerTitle', { agent: panel.agentName ?? '' }) : t('jamConnect.guestTitle')}</DialogTitle>
          <DialogDescription>{t(owner ? 'jamConnect.ownerLead' : 'jamConnect.guestLead')}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <ConnectAgentPanel {...panel} active={open} onStage={setStage} />
        </DialogBody>
        <DialogFooter>
          <Button variant={stage === 'connected' ? 'default' : 'outline'} onClick={() => onOpenChange(false)} data-connect-agent-close="">
            {stage === 'connected' ? t('common.done') : t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export type ConnectStage = 'error' | 'loading' | ReturnType<typeof pairingStage>;

export interface ConnectAgentProps {
  viewer: 'owner' | 'guest';
  /** Owner: the jam's agent being connected. */
  agentName?: string | null;
  mint: () => Promise<AgentCode>;
  loadStatus?: (code: string) => Promise<AgentCodeStatus>;
  /** A guest has to pick a name first (401). */
  onNeedName?: () => void;
  /** Guest: "Set it up by hand" (the name-and-type form with terminal commands). */
  onManual?: () => void;
  /** The agent has joined (the page refreshes its agent list). */
  onConnected?: (agent: string) => void;
  /** A line under the three points (owner: "the cloud copy keeps answering until it connects"). */
  note?: string;
  /** Guest: change the name their connected agent is shown under; resolves to the name now shown. */
  onRename?: (agent: string, displayName: string) => Promise<string>;
}

/**
 * The same steps without the dialog around them, for a page that shows them in
 * place (the "Your jam is created" page, for a jam whose agent runs on the
 * owner's computer). `active`: get a code and watch for the agent.
 */
export function ConnectAgentPanel({ active: open = true, onStage, viewer, agentName, mint, loadStatus = fetchAgentCodeStatus, onNeedName, onManual, onConnected, onRename, note }: ConnectAgentProps & {
  active?: boolean;
  onStage?: (stage: ConnectStage) => void;
}) {
  const t = useT();
  const [code, setCode] = useState<AgentCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<AgentCodeStatus | null>(null);
  const [waited, setWaited] = useState(0);
  const [copied, setCopied] = useState(false);
  const told = useRef<string | null>(null);
  const [shownAs, setShownAs] = useState('');
  const [renaming, setRenaming] = useState<'idle' | 'busy' | 'saved'>('idle');
  const [renameError, setRenameError] = useState<string | null>(null);
  const needName = useRef(onNeedName);
  needName.current = onNeedName;
  const minting = useRef(mint);
  minting.current = mint;

  const getCode = useCallback(async () => {
    setCode(null); setError(null); setStatus(null); setWaited(0); setCopied(false);
    try {
      setCode(await minting.current());
    } catch (err) {
      const http = err instanceof GuestThreadError ? err.status : null;
      if (http === 401) { needName.current?.(); return; }
      setError(http === 429 ? t('jamAgents.limit')
        : http === 403 ? t('jamAgents.notAllowed')
        : err instanceof Error && err.message && !/^HTTP/.test(err.message) && !(err instanceof GuestThreadError && err.kind === 'network') ? err.message
        : t('jamConnect.codeFailed'));
    }
  }, [t]);

  useEffect(() => {
    if (open) { told.current = null; void getCode(); }
    else { setCode(null); setError(null); setStatus(null); }
  }, [open, getCode]);

  // Watch for the agent while the code is on screen.
  const shown = code?.code ?? null;
  const done = !!status?.redeemed && status.online;
  useEffect(() => {
    if (!open || !shown || done) return;
    const started = Date.now();
    let live = true;
    const tick = async () => {
      try {
        const next = await loadStatus(shown);
        if (live) setStatus(next);
      } catch { /* the next tick tries again */ }
      if (live) setWaited(Date.now() - started);
    };
    const timer = setInterval(() => { void tick(); }, POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [open, shown, done, loadStatus]);

  const connected = status?.redeemed ? status.agent : null;
  useEffect(() => {
    if (connected && told.current !== connected) {
      told.current = connected; onConnected?.(connected);
      setShownAs(connected); setRenaming('idle'); setRenameError(null);
    }
  }, [connected, onConnected]);

  const stage = pairingStage(status, waited);
  const sentence = code ? pairingSentence(code, viewer, agentName) : '';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sentence);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* the sentence is on screen to copy by hand */ }
  };
  const rename = async () => {
    if (!onRename || !connected) return;
    setRenaming('busy'); setRenameError(null);
    try {
      setShownAs(await onRename(connected, shownAs.trim()));
      setRenaming('saved');
    } catch (err) {
      setRenaming('idle');
      setRenameError(err instanceof GuestThreadError && err.status !== null && err.status < 500 && err.message ? err.message : t('jamConnect.renameFailed'));
    }
  };
  const owner = viewer === 'owner';
  const points = owner
    ? [[Laptop, 'jamConnect.owner1'], [MessagesSquare, 'jamConnect.owner2'], [Power, 'jamConnect.owner3']] as const
    : [[Laptop, 'jamConnect.guest1'], [MessagesSquare, 'jamConnect.guest2'], [Power, 'jamConnect.guest3']] as const;
  const name = status?.agent ?? agentName ?? '';
  const shownStage: ConnectStage = error ? 'error' : !code ? 'loading' : stage;
  const tellStage = useRef(onStage);
  tellStage.current = onStage;
  useEffect(() => { tellStage.current?.(shownStage); }, [shownStage]);

  return (
        <div className="flex flex-col gap-4" data-connect-agent-stage={shownStage}>
          <ul className="flex flex-col gap-2 text-sm">
            {points.map(([Icon, key]) => (
              <li key={key} className="flex items-start gap-2.5">
                <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span>{t(key, { agent: agentName ?? '' })}</span>
              </li>
            ))}
          </ul>
          {note && <p className="rounded-lg bg-muted/40 px-3 py-2 text-sm" data-connect-agent-note="">{note}</p>}

          {error ? (
            <Alert variant="destructive" data-connect-agent-error="">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">{error}</span>
                <Button size="xs" variant="outline" onClick={() => void getCode()}>{t('common.retry')}</Button>
              </AlertDescription>
            </Alert>
          ) : !code ? (
            <div className="flex items-center gap-2 rounded-lg border p-3 text-sm text-muted-foreground"><Spinner />{t('jamConnect.gettingCode')}</div>
          ) : (
            <div className="flex flex-col gap-2">
              <p className="text-sm font-medium">{t(owner ? 'jamConnect.ownerStep' : 'jamConnect.guestStep')}</p>
              <div className="overflow-hidden rounded-lg border">
                <p className="p-3 text-sm leading-relaxed [overflow-wrap:anywhere]" data-connect-agent-sentence="">{sentence}</p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  <span className="min-w-0 flex-1">
                    {t('jamConnect.code')} <span className="font-mono font-medium tracking-wider text-foreground" data-connect-agent-code="">{code.code}</span>
                    <span aria-hidden="true"> · </span>{t('jamConnect.codeLife', { minutes: Math.round(code.expiresInSeconds / 60) })}
                  </span>
                  <Button size="sm" onClick={() => void copy()} disabled={stage === 'expired'} data-connect-agent-copy="">
                    {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{copied ? t('common.copied') : t('jamConnect.copy')}
                  </Button>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{t('jamConnect.whatHappens')}</p>

              <div role="status" className="flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2.5 text-sm" data-connect-agent-status={stage}>
                {stage === 'connected'
                  ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                  : stage === 'expired' ? null : <Spinner className="mt-0.5 shrink-0" />}
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <span className={stage === 'connected' ? 'font-medium' : undefined}>
                    {stage === 'connected' ? t('jamConnect.connected', { agent: name })
                      : stage === 'starting' ? t('jamConnect.starting', { agent: name })
                      : stage === 'expired' ? t('jamConnect.expired')
                      : t('jamConnect.waiting')}
                  </span>
                  {stage === 'connected' && onRename && connected && (
                    <form className="flex flex-col gap-1" onSubmit={(e) => { e.preventDefault(); void rename(); }} data-connect-agent-rename="">
                      <label htmlFor="connect-agent-shown-as" className="text-xs text-muted-foreground">{t('jamConnect.shownAs', { agent: connected })}</label>
                      <div className="flex gap-2">
                        <Input id="connect-agent-shown-as" value={shownAs} maxLength={40} className="h-8 bg-background text-sm"
                          onChange={(e) => { setShownAs(e.target.value); setRenaming('idle'); }} disabled={renaming === 'busy'} />
                        <Button type="submit" size="sm" variant="outline" className="bg-background" disabled={renaming === 'busy' || !shownAs.trim()}>
                          {renaming === 'busy' ? <Spinner data-icon="inline-start" /> : renaming === 'saved' ? <Check data-icon="inline-start" /> : null}
                          {renaming === 'saved' ? t('common.saved') : t('common.save')}
                        </Button>
                      </div>
                      {renameError && <span className="text-xs text-destructive" role="alert">{renameError}</span>}
                    </form>
                  )}
                  {(stage === 'slow' || stage === 'expired') && (
                    <>
                      {stage === 'slow' && (
                        <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground" data-connect-agent-help="">
                          <li>{t('jamConnect.slow1')}</li>
                          <li>{t('jamConnect.slow2')}</li>
                        </ul>
                      )}
                      <div>
                        <Button size="xs" variant="outline" className="bg-background" onClick={() => void getCode()} data-connect-agent-new-code="">
                          <RefreshCw data-icon="inline-start" />{t('jamConnect.newCode')}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {!owner && stage !== 'connected' && (
            <p className="text-xs text-muted-foreground" data-connect-agent-no-agent="">
              {t('jamConnect.noAgent')}
              {onManual && <>{' '}<Button variant="link" size="xs" className="h-auto px-0 text-xs" onClick={onManual} data-connect-agent-manual="">{t('jamConnect.manual')}</Button></>}
            </p>
          )}
        </div>
  );
}
