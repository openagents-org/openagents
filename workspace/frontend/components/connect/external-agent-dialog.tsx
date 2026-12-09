'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Check, CircleCheck, Copy } from 'lucide-react';
import { toast } from 'sonner';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Field, FieldDescription, FieldLabel, FieldTitle } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { AgentIcon } from '@/components/icons/agent-icons';
import {
  EXTERNAL_AGENT_NAME, EXTERNAL_APPS, externalAppLabel, externalWakeHint, suggestAgentName,
} from '@/lib/external-agents';
import type { ExternalAgent, ExternalAgentApp, ExternalAgentSetup } from '@/lib/types';

function CopyButton({ text }: { text: string }) {
  const t = useT();
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  return (
    <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => copyToClipboard(text)}>
      {isCopied ? <Check data-icon="inline-start" className="text-success" /> : <Copy data-icon="inline-start" />}
      <span aria-live="polite">{t(isCopied ? 'connect.externalCopied' : 'connect.externalCopy')}</span>
    </Button>
  );
}

function Step({ number, title, children }: { number?: number; title: string; children: ReactNode }) {
  return (
    <section className="flex gap-3">
      {number !== undefined && <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">{number}</span>}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <h4 className="text-sm font-medium leading-6">{title}</h4>
        {children}
      </div>
    </section>
  );
}

/** The webhook that wakes the agent on a mention (Grok routines, or any app that offers one). */
function WebhookForm({ agent, onSaved }: { agent: ExternalAgent; onSaved: (agent: ExternalAgent) => void }) {
  const t = useT();
  const [url, setUrl] = useState(agent.webhookUrl ?? '');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const dirty = url.trim() !== (agent.webhookUrl ?? '') || key.trim() !== '';

  const save = async () => {
    setBusy('save');
    try {
      onSaved(await workspaceApi.setExternalAgentWebhook(agent.agentName, url.trim(), key.trim() || undefined));
      setKey('');
      toast.success(t(url.trim() ? 'connect.externalWebhookSaved' : 'connect.externalWebhookCleared'));
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t('connect.externalWebhookFailed'));
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    try {
      const result = await workspaceApi.testExternalAgentWebhook(agent.agentName);
      if (result.ok) toast.success(t('connect.externalWebhookTestOk'));
      else toast.error(result.error || t('connect.externalWebhookFailed'));
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t('connect.externalWebhookFailed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <Field>
        <FieldLabel htmlFor="external-webhook-url">{t('connect.externalWebhookUrl')}</FieldLabel>
        <Input id="external-webhook-url" value={url} onChange={(e) => setUrl(e.target.value)}
          placeholder="https://" className="h-9 font-mono text-sm" autoComplete="off" />
      </Field>
      <Field>
        <FieldLabel htmlFor="external-webhook-key">{t('connect.externalWebhookKey')}</FieldLabel>
        <Input id="external-webhook-key" type="password" value={key} onChange={(e) => setKey(e.target.value)}
          placeholder={agent.hasWebhookKey ? t('connect.externalWebhookKeySaved') : ''} className="h-9 font-mono text-sm" autoComplete="off" />
        <FieldDescription>{t('connect.externalWebhookKeyHint')}</FieldDescription>
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={save} disabled={!dirty || busy !== null}>
          {busy === 'save' && <Spinner data-icon="inline-start" />}{t('connect.externalWebhookSave')}
        </Button>
        <Button size="sm" variant="outline" onClick={test} disabled={!agent.webhookUrl || dirty || busy !== null}>
          {busy === 'test' && <Spinner data-icon="inline-start" />}{t('connect.externalWebhookTest')}
        </Button>
      </div>
      {agent.lastDeliveryError && <p className="text-xs text-destructive">{t('connect.externalWakeFailed', { error: agent.lastDeliveryError })}</p>}
    </div>
  );
}

/**
 * Add an agent from another app, or manage one: the address to add in that
 * app, the message to paste into its chat, and how a mention wakes it.
 * `agent` null starts a new one.
 */
export function ExternalAgentDialog({ open, agent, onOpenChange, onChanged }: {
  open: boolean;
  agent: ExternalAgent | null;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
}) {
  const t = useT();
  const [app, setApp] = useState<ExternalAgentApp>('chatgpt');
  const [displayName, setDisplayName] = useState('');
  const [handle, setHandle] = useState('');
  const [handleEdited, setHandleEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<ExternalAgent | null>(agent);
  const [setup, setSetup] = useState<ExternalAgentSetup | null>(null);

  // Opening for an agent that is not linked yet needs a fresh code: a code is shown only once.
  useEffect(() => {
    if (!open) return;
    setCurrent(agent);
    setSetup(null);
    setDisplayName('');
    setHandle('');
    setHandleEdited(false);
    if (agent && !agent.linked) {
      workspaceApi.newExternalAgentLinkCode(agent.agentName).then((data) => { setSetup(data); setCurrent(data); }).catch(() => {});
    }
  }, [open, agent]);

  // While the other app has not linked yet, watch for it.
  const waiting = open && !!current && !current.linked;
  const name = current?.agentName;
  useEffect(() => {
    if (!waiting || !name) return;
    const timer = setInterval(() => {
      workspaceApi.listExternalAgents().then((list) => {
        const fresh = list.find((entry) => entry.agentName === name);
        if (fresh?.linked) { setCurrent(fresh); onChanged(); }
      }).catch(() => {});
    }, 4000);
    return () => clearInterval(timer);
  }, [waiting, name, onChanged]);

  const appName = (id: ExternalAgentApp) => externalAppLabel(id) ?? t('connect.externalOtherApp');
  const validHandle = EXTERNAL_AGENT_NAME.test(handle);

  const create = async () => {
    if (!validHandle || busy) return;
    setBusy(true);
    try {
      const data = await workspaceApi.addExternalAgent(handle, app, displayName.trim() || undefined);
      setSetup(data);
      setCurrent(data);
      onChanged();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t('connect.externalAddFailed'));
    } finally {
      setBusy(false);
    }
  };

  const reconnect = async () => {
    if (!current || busy) return;
    setBusy(true);
    try {
      setSetup(await workspaceApi.newExternalAgentLinkCode(current.agentName));
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t('connect.externalAddFailed'));
    } finally {
      setBusy(false);
    }
  };

  const label = current ? appName(current.app) : '';
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{current ? t('connect.externalSetupTitle', { name: current.displayName, app: label }) : t('connect.externalNewTitle')}</DialogTitle>
          <DialogDescription>{current ? t('connect.externalSetupHint', { app: label }) : t('connect.externalNewHint')}</DialogDescription>
        </DialogHeader>
        {!current ? (
          <>
            <DialogBody className="space-y-4">
              <Field>
                <FieldLabel>{t('connect.externalApp')}</FieldLabel>
                <RadioGroup value={app} onValueChange={(value) => setApp(value as ExternalAgentApp)} className="grid gap-1.5 sm:grid-cols-2">
                  {EXTERNAL_APPS.map((entry) => (
                    <FieldLabel key={entry.id} htmlFor={`external-app-${entry.id}`}>
                      <Field orientation="horizontal">
                        <RadioGroupItem value={entry.id} id={`external-app-${entry.id}`} />
                        <AgentIcon name={entry.icon} size={20} />
                        <FieldTitle className="flex-1">{appName(entry.id)}</FieldTitle>
                      </Field>
                    </FieldLabel>
                  ))}
                </RadioGroup>
              </Field>
              <Field>
                <FieldLabel htmlFor="external-display-name">{t('connect.externalDisplayName')}</FieldLabel>
                <Input id="external-display-name" value={displayName} maxLength={64} placeholder={t('connect.externalDisplayNamePlaceholder')}
                  onChange={(e) => { setDisplayName(e.target.value); if (!handleEdited) setHandle(suggestAgentName(e.target.value)); }} />
              </Field>
              <Field>
                <FieldLabel htmlFor="external-handle">{t('connect.externalHandle')}</FieldLabel>
                <Input id="external-handle" value={handle} maxLength={64} className="font-mono" aria-invalid={handle.length > 0 && !validHandle}
                  onChange={(e) => { setHandle(e.target.value); setHandleEdited(true); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); create(); } }} />
                <FieldDescription>{t('connect.externalHandleHint')}</FieldDescription>
              </Field>
              <p className="text-xs leading-relaxed text-muted-foreground">{t('connect.externalDataNote')}</p>
            </DialogBody>
            <DialogFooter>
              <Button onClick={create} disabled={busy || !validHandle}>
                {busy && <Spinner data-icon="inline-start" />}{t('connect.externalContinue')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <DialogBody className="space-y-5">
            {setup ? (
              <>
                <Step number={1} title={t('connect.externalStepAdd', { app: label })}>
                  <p className="text-xs leading-relaxed text-muted-foreground">{t('connect.externalStepAddHint', { app: label })}</p>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded-md border bg-muted/50 px-2.5 py-1.5 font-mono text-xs">{setup.mcpUrl}</code>
                    <CopyButton text={setup.mcpUrl} />
                  </div>
                </Step>
                <Step number={2} title={t('connect.externalStepPaste', { app: label })}>
                  <Textarea readOnly value={setup.setupMessage} className="max-h-40 min-h-28 resize-none text-xs leading-relaxed" onFocus={(e) => e.target.select()} />
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-xs text-muted-foreground">{t('connect.externalCodeNote')}</p>
                    <CopyButton text={setup.setupMessage} />
                  </div>
                </Step>
              </>
            ) : !current.linked ? (
              <div className="flex justify-center py-6"><Spinner /></div>
            ) : null}
            <Step number={setup ? 3 : undefined} title={t('connect.externalStepWake')}>
              <p className={current.linked ? 'flex items-center gap-1.5 text-xs text-success' : 'flex items-center gap-1.5 text-xs text-muted-foreground'}>
                {current.linked ? <CircleCheck className="size-3.5" /> : <Spinner className="size-3" />}
                {current.linked
                  ? t('connect.externalLinked', { client: current.linkedClientName || label })
                  : t('connect.externalWaiting', { app: label })}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">{t(externalWakeHint(current.app), { app: label })}</p>
              {(current.app === 'grok' || current.app === 'other' || current.webhookUrl) && (
                <WebhookForm key={current.agentName} agent={current} onSaved={(saved) => { setCurrent({ ...current, ...saved }); onChanged(); }} />
              )}
            </Step>
            {current.linked && !setup && (
              <div className="flex items-center justify-between gap-3 border-t pt-4">
                <p className="text-xs text-muted-foreground">{t('connect.externalReconnectHint', { app: label })}</p>
                <Button size="sm" variant="outline" onClick={reconnect} disabled={busy}>
                  {busy && <Spinner data-icon="inline-start" />}{t('connect.externalReconnect')}
                </Button>
              </div>
            )}
          </DialogBody>
        )}
      </DialogContent>
    </Dialog>
  );
}
