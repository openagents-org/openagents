'use client';

import React, { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, CheckCircle2, ChevronDown, KeyRound, LogIn, RefreshCw, ShieldCheck, TerminalSquare, Timer } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { AgentIcon } from '@/components/icons/agent-icons';
import type { AgentCatalogEntry } from '@/lib/types';
import { modelProblem, type AgentSetupProps } from './agent-setup-types';
import type { AgentSetupForm } from './use-agent-setup-form';
import { agentDisplayName } from './agent-display-name';
import { AgentNameField, WorkingDirectoryField } from './agent-setup-name-fields';
import { CodexModeField, DeviceModelField } from './agent-setup-model-fields';
import { NativeCredentialFields } from './agent-setup-credentials';
import { BROWSER_LOGIN_TYPES, BrowserAgentLogin } from './browser-agent-login';
import { ManualSignInGuide } from './agent-setup-manual-sign-in';
import { AgentSetupKeyLink } from './agent-setup-key-link';
import { AgentSetupAuthChoice, type AuthChoice, type AuthOption } from './agent-setup-auth-choice';
import { Spinner } from '@/components/ui/spinner';
import { EndpointModelPicker } from './endpoint-model-picker';
import { Separator } from '@/components/ui/separator';

const LOGIN_METHOD_LABELS: Record<string, MessageKey> = {
  chatgpt: 'agentSetup.loginMethod.chatgpt',
  copilot: 'agentSetup.loginMethod.copilot',
};

/** Agents usually run on a key, whose sign-in is only another product's plan. */
const KEY_FIRST = new Set(['opencode']);

/** Name first, then authenticate; optional model discovery never gates progress. */
export function AgentSetupWizard({ form, props, entry, onSubmit }: {
  form: AgentSetupForm; props: AgentSetupProps; entry: AgentCatalogEntry; onSubmit: () => void;
}) {
  const t = useT();
  const [step, setStep] = useState<1 | 2>(1);
  useEffect(() => setStep(1), [entry.name, props.node.nodeId]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [customEndpoint, setCustomEndpoint] = useState(!!form.baseUrl);
  const [keyError, setKeyError] = useState(false);
  const [browserSignedIn, setBrowserSignedIn] = useState(false);
  // The terminal sign-in, folded under the browser link until the link fails.
  const [manualOpen, setManualOpen] = useState(false);
  const [loginMethod, setLoginMethod] = useState<string | null>(null);
  // Set once the person starts a browser sign-in here. From then on only that
  // sign-in can say "signed in": detection reading an old credentials file
  // mid-login swapped the sign-in box for "Already signed in", which cancelled
  // the login and added the agent on a sign-in that did not work.
  const [loginStarted, setLoginStarted] = useState(false);
  useEffect(() => { setBrowserSignedIn(false); setManualOpen(false); setLoginMethod(null); setLoginStarted(false); }, [entry.name, props.node.nodeId]);
  const agent = agentDisplayName(entry);
  // Agents with their own credential variables (KIMI_API_KEY, …): the key and
  // any endpoint the person typed into them, for the key test.
  const typedKey = {
    apiKey: Object.entries(form.nativeValues).find(([k, v]) => /(_API_KEY|_TOKEN|_KEY)$/.test(k) && v.trim())?.[1] || '',
    baseUrl: Object.entries(form.nativeValues).find(([k, v]) => /_BASE_URL$/.test(k) && v.trim())?.[1] || '',
  };
  const device = props.node.name || props.node.hostname || '';
  const runtime = form.runtimeByType[entry.name];
  // Detection sends booleans only: never request the machine's existing key.
  // A sign-in the device is still checking is not trusted yet.
  const signInChecking = runtime?.signInChecking === true;
  const detectedSignedIn = !!runtime?.installed && !signInChecking && (runtime.signedIn === true || runtime.auth?.mode === 'subscription');
  const signedIn = browserSignedIn || (!loginStarted && detectedSignedIn);
  // An agent with several accounts to sign in to (OpenCode: ChatGPT or Copilot)
  // names them; the user picks one before the link is made. One this page
  // doesn't know is left to the terminal.
  const loginMethods = (runtime?.browserLoginMethods || []).filter((m) => m in LOGIN_METHOD_LABELS);
  const browserLogin = runtime?.browserLogin === true && BROWSER_LOGIN_TYPES.includes(entry.name)
    && (loginMethods.length > 0 || !runtime?.browserLoginMethods);
  const method = loginMethods.length ? (loginMethod && loginMethods.includes(loginMethod) ? loginMethod : loginMethods[0]) : undefined;
  const canSignIn = !!form.creds.deviceLoginCommand;
  // OpenCode has no account of its own: most people give it a key, and its
  // sign-in only reuses another product's plan. So the key comes first.
  const keyFirst = KEY_FIRST.has(entry.name);
  const choice = form.setupAuth ?? (signedIn && canSignIn ? 'subscription' : keyFirst ? 'key' : null);
  const loginCommand = form.creds.deviceLoginCommand;
  const installLater = runtime?.installed === false;
  const subscription: AuthOption[] = canSignIn ? [{ id: 'subscription' as const, icon: LogIn,
    title: t(keyFirst ? 'agentSetup.subscriptionPlan' : 'agentSetup.subscription'),
    description: t(keyFirst ? 'agentSetup.subscriptionPlanHint' : 'agentSetup.subscriptionHint') }] : [];
  const key: AuthOption = { id: 'key', icon: KeyRound, title: t('agentSetup.key'), description: t('agentSetup.keyHint') };
  const options: AuthOption[] = [
    ...(keyFirst ? [key, ...subscription] : [...subscription, key]),
    { id: 'later', icon: Timer, title: t('agentSetup.later'), description: t('agentSetup.laterHint') },
  ];
  const choose = (next: AuthChoice) => {
    form.setSetupAuth(next);
    form.setApiKey('');
    form.setNativeValues({});
    form.setBaseUrl('');
    setCustomEndpoint(false);
    form.byokState.setAccessId('');
    form.creds.setKeepCurrent(false);
    form.creds.setSignInPick(next === 'subscription');
    form.creds.setUseDeviceKey(false);
    form.creds.setCredsTouched(true);
    form.setError(null);
    setKeyError(false);
  };
  const nameInvalid = !form.name.trim() || !!form.nameClash || !!form.nameError;
  const deviceModels = runtime?.cliModels || [];
  // The endpoint's own model field on step 2: an endpoint has no list to match a name to.
  const endpointModelInvalid = choice === 'key' && customEndpoint && !!modelProblem(form.model);
  const continueDisabled = form.busy || nameInvalid || props.extensions?.disabled;
  const continueToAccount = () => {
    if (continueDisabled) return;
    // Its error sits in the optional settings, which may be folded away.
    if (modelProblem(form.model, deviceModels)) { setSettingsOpen(true); return; }
    if (!/^[a-zA-Z0-9_-]+$/.test(form.name.trim())) { form.setNameError(t('connect.agentNameInvalid')); return; }
    setStep(2);
  };
  const back = () => {
    if (step === 2) setStep(1);
    else form.backToSelection();
  };
  const submit = () => {
    if (step !== 2 || submitDisabled) return;
    if (!choice) { form.setError(t('agentSetup.chooseAuth')); return; }
    if (choice === 'key' && (form.nativeCreds.length
      ? form.nativeCreds.some((f) => !(form.nativeValues[f.name] || '').trim())
      : !form.apiKey.trim())) { setKeyError(true); return; }
    if (endpointModelInvalid) return;
    form.setSetupAuth(choice);
    onSubmit();
  };
  const submitDisabled = (choice === 'key' && form.detailState !== 'ready') || form.busy || props.extensions?.disabled || nameInvalid || !choice ||
    (choice === 'subscription' && !signedIn && ((browserLogin && !manualOpen) || !installLater));

  return (
    <form data-testid="agent-setup-wizard" className="flex h-full min-h-0 w-full flex-col bg-background" onSubmit={(event) => { event.preventDefault(); if (step === 1) continueToAccount(); else submit(); }}>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-7 px-5 py-7 sm:px-8">
          <Button type="button" variant="ghost" size="sm" onClick={form.backToSelection} disabled={form.busy} className="-ml-2 self-start text-muted-foreground">
            <ArrowLeft data-icon="inline-start" />{t('agentSetup.changeAgent')}
          </Button>
          <ol aria-label={t('agentSetup.progress')} className="flex items-center gap-3 text-sm">
            {[{ number: 1, label: t('agentSetup.nameStep') }, { number: 2, label: t('agentSetup.accountStep') }].map(({ number, label }) => (
              <li key={number} aria-current={step === number ? 'step' : undefined} className={cn('flex items-center gap-2', step === number ? 'font-medium text-foreground' : 'text-muted-foreground')}>
                {number === 2 && <Separator className="mr-1 data-horizontal:w-8" />}
                <span aria-hidden="true" className={cn('flex size-6 items-center justify-center rounded-full text-xs', step >= number ? 'bg-foreground text-background' : 'bg-muted')}>{step > number ? <Check className="size-3.5" /> : number}</span>
                {label}
              </li>
            ))}
          </ol>
          <header className="flex items-center gap-4">
            <AgentIcon name={entry.name} size={48} />
            <div className="min-w-0">
              <h1 className="text-2xl font-semibold tracking-tight">{t(step === 1 ? 'agentSetup.nameTitle' : 'agentSetup.authTitle', { agent })}</h1>
              <p className="mt-1 text-sm text-muted-foreground">{t('connect.agentRunsOn', { device })}</p>
            </div>
          </header>

          {step === 1 ? (
            <section data-testid="agent-setup-details-step" className="flex flex-col gap-5">
              <p className="text-sm leading-relaxed text-muted-foreground">{t('agentSetup.nameHint')}</p>
              <fieldset disabled={form.busy}><AgentNameField form={form} concise /></fieldset>
              <p className="text-xs leading-relaxed text-muted-foreground">{t('connect.agentNameUniqueHint')}</p>
            </section>
          ) : (
            <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-4 py-3 text-sm">
              <span className="min-w-0 truncate"><span className="text-muted-foreground">{t('connect.nodeAgentNameLabel')}: </span><span className="font-medium">{form.name}</span></span>
              <Button type="button" variant="link" size="xs" onClick={() => setStep(1)} disabled={form.busy}>{t('agentSetup.editName')}</Button>
            </div>
          )}

            <div hidden={step !== 2}><section data-testid="agent-setup-auth-step" className="flex flex-col gap-5">
              <p className="text-sm leading-relaxed text-muted-foreground">{t('agentSetup.authHint')}</p>
              <div role="status" className="flex items-start gap-2.5 text-sm">
                {form.detecting || (signInChecking && !signedIn) ? <Spinner aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" /> : signedIn ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" /> : <ShieldCheck className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
                <div className="flex-1 leading-relaxed">
                  {t(form.detecting || (signInChecking && !signedIn) ? 'agentSetup.checking' : signedIn ? 'agentSetup.signedIn' : form.detectTimedOut ? 'agentSetup.checkingFailed' : runtime?.signedIn === false ? 'agentSetup.notSignedIn' : 'agentSetup.unknown', { device })}
                </div>
                <Button type="button" variant="link" size="xs" className="h-auto shrink-0 px-0" onClick={() => void form.reDetect()} disabled={form.detecting}>{t('agentSetup.checkAgain')}</Button>
              </div>
              <AgentSetupAuthChoice options={options} value={choice} disabled={form.busy} onChange={choose} />
              {!canSignIn && form.detailState === 'ready' && <p className="text-xs text-muted-foreground">{t('agentSetup.keyOnly')}</p>}
              <fieldset disabled={form.busy || step !== 2} className="flex min-w-0 flex-col gap-4">
                {choice === 'subscription' && (signedIn ? (
                  <p className="text-sm text-muted-foreground">{t('agentSetup.signedInHint')}</p>
                ) : (
                  <div className="flex flex-col gap-3 border-t pt-5">
                    <h2 className="text-sm font-medium">{t('agentSetup.signInTitle', { device })}</h2>
                    {browserLogin ? <>
                      {loginMethods.length > 1 && <div className="flex flex-col gap-2">
                        <p id="agent-login-method" className="text-sm text-muted-foreground">{t('agentSetup.loginMethodLabel', { agent })}</p>
                        <ToggleGroup type="single" variant="outline" size="sm" spacing={1} className="flex-wrap" aria-labelledby="agent-login-method" value={method} onValueChange={(next) => { if (next) setLoginMethod(next); }}>
                          {loginMethods.map((m) => <ToggleGroupItem key={m} value={m} data-testid={`agent-login-method-${m}`}>{t(LOGIN_METHOD_LABELS[m])}</ToggleGroupItem>)}
                        </ToggleGroup>
                      </div>}
                      <BrowserAgentLogin key={`${props.node.nodeId}:${entry.name}:${method || ''}`} api={props.api} nodeId={props.node.nodeId} type={entry.name} method={method} agent={agent} needsInstall={installLater} onStarted={() => setLoginStarted(true)} onSignedIn={() => { setBrowserSignedIn(true); void form.reDetect(); }} onFailed={() => { setManualOpen(true); setLoginStarted(false); }} />
                      <Collapsible data-testid="agent-setup-manual-toggle" open={manualOpen} onOpenChange={setManualOpen} className="group/manual mt-1">
                        <CollapsibleTrigger className="flex items-center gap-1.5 rounded-md text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
                          <TerminalSquare className="size-4 shrink-0" />{t('agentSetup.manualToggle')}<ChevronDown className="size-4 shrink-0 transition-transform group-data-[state=open]/manual:rotate-180" />
                        </CollapsibleTrigger>
                        <CollapsibleContent className="pt-4">
                          <ManualSignInGuide type={entry.name} agent={agent} device={device} command={loginCommand} installLater={installLater} checking={form.detecting} onCheck={() => void form.reDetect()} onUseKey={() => choose('key')} />
                        </CollapsibleContent>
                      </Collapsible>
                    </> : form.signIn ? <>
                      <p className="text-sm leading-relaxed text-muted-foreground">{t(installLater ? 'agentSetup.installHint' : 'agentSetup.signInHint', { agent, device })}</p>
                      <Button type="button" variant="outline" onClick={form.signIn} className="w-fit">{t('agentSetup.openSignIn', { agent })}<ArrowRight data-icon="inline-end" /></Button>
                      <Button type="button" variant="outline" className="w-fit" onClick={() => void form.reDetect()} disabled={form.detecting}><RefreshCw data-icon="inline-start" className={cn(form.detecting && 'animate-spin')} />{t('agentSetup.checkAgain')}</Button>
                    </> : (
                      <ManualSignInGuide type={entry.name} agent={agent} device={device} command={loginCommand} installLater={installLater} checking={form.detecting} onCheck={() => void form.reDetect()} onUseKey={() => choose('key')} />
                    )}
                    <p className="text-xs text-muted-foreground">{t('agentSetup.accountModelHint')}</p>
                  </div>
                ))}
                {choice === 'key' && form.detailState !== 'ready' && (
                  form.detailState === 'loading' ? <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner aria-hidden="true" />{t('agentSetup.loading')}</p> :
                  <div role="alert" className="flex items-center justify-between gap-3 text-sm"><span>{t('agentSetup.loadError')}</span><Button type="button" variant="outline" onClick={form.retryDetail}>{t('agentSetup.retry')}</Button></div>
                )}
                {choice === 'key' && form.detailState === 'ready' && (
                  <div className="flex flex-col gap-5 border-t pt-5">
                    {form.nativeCreds.length > 0 ? <NativeCredentialFields form={form} includeModel={false} /> : (
                      <Field>
                        <FieldLabel htmlFor="setup-api-key">{t('agentSetup.keyLabel')}</FieldLabel>
                        <Input id="setup-api-key" type="password" autoComplete="off" spellCheck={false} value={form.apiKey} onChange={(event) => { form.setApiKey(event.target.value); setKeyError(false); }} placeholder={t('agentSetup.keyPlaceholder')} aria-invalid={keyError} />
                      </Field>
                    )}
                    {keyError && <p role="alert" className="text-sm text-destructive">{t('agentSetup.keyRequired')}</p>}
                    <AgentSetupKeyLink type={entry.name} />
                    <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"><ShieldCheck className="mt-0.5 size-4 shrink-0" /><p>{t('agentSetup.keySecurity', { device })}</p></div>
                    {!form.detail?.provider_locked && (
                      <Field orientation="horizontal">
                        <Checkbox id="setup-custom-endpoint" checked={customEndpoint} onCheckedChange={(checked) => { setCustomEndpoint(checked === true); if (checked !== true) form.setBaseUrl(''); }} />
                        <FieldLabel htmlFor="setup-custom-endpoint" className="font-normal">{t('agentSetup.customEndpoint')}</FieldLabel>
                      </Field>
                    )}
                    {customEndpoint && <Field><FieldLabel htmlFor="setup-endpoint">{t('agentSetup.endpoint')}</FieldLabel><Input id="setup-endpoint" type="url" value={form.baseUrl} onChange={(event) => form.setBaseUrl(event.target.value)} placeholder="https://api.example.com/v1" /></Field>}
                    {/* Every key gets a quick test that also lists its models to pick from:
                        on the custom endpoint when one is set, else the agent's default provider. */}
                    <EndpointModelPicker api={props.api} nodeId={props.node.nodeId} type={entry.name} requireBaseUrl={customEndpoint}
                      baseUrl={customEndpoint ? form.baseUrl : typedKey.baseUrl} apiKey={form.nativeCreds.length > 0 ? typedKey.apiKey : form.apiKey}
                      value={form.model} onChange={form.setModel} invalid={customEndpoint && endpointModelInvalid} invalidMessage={t('agentSetup.modelIdInvalid')} />
                    {form.creds.customCodex && <CodexModeField form={form} />}
                  </div>
                )}
                {choice === 'later' && <p className="border-t pt-5 text-sm leading-relaxed text-muted-foreground">{t('agentSetup.laterNote', { device })}</p>}
              </fieldset>
            </section></div>
            {/* Kept mounted while folded, so what was typed in it survives. */}
            {step === 1 && <Collapsible data-testid="agent-setup-optional-settings" open={settingsOpen} onOpenChange={setSettingsOpen} className="group/settings border-t pt-5">
              <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 rounded-md text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
                <span>{t('agentSetup.optionalSettings')}<span className="mt-1 block text-xs">{form.model || t('connect.nodeModelAuto')}</span></span><ChevronDown className="size-4 shrink-0 transition-transform group-data-[state=open]/settings:rotate-180" />
              </CollapsibleTrigger>
              {/* forceMount keeps the fields (and their values) mounted; hidden while closed, or the section never folds. */}
              <CollapsibleContent forceMount className="pt-5 data-[state=closed]:hidden">
              <fieldset disabled={form.busy} className="flex min-w-0 flex-col gap-5">
                  <DeviceModelField form={form} deviceModels={deviceModels} />
                  {/* The custom endpoint lives with the key in the next step; say so here, where people look for it. */}
                  {!form.detail?.provider_locked && <p className="-mt-2 text-xs text-muted-foreground">{t('agentSetup.customEndpointPointer')}</p>}
                <div><WorkingDirectoryField form={form} api={props.api} node={props.node} extensions={props.extensions} /></div>
              </fieldset>
              </CollapsibleContent>
            </Collapsible>}
          {form.error && <p role="alert" className="text-sm leading-relaxed text-destructive">{form.error}</p>}
        </div>
      </div>
      <footer className="shrink-0 border-t bg-background">
        <div className="mx-auto flex w-full max-w-2xl items-center justify-between gap-3 px-5 py-4 sm:px-8">
          <Button type="button" variant="ghost" onClick={back} disabled={form.busy}><ArrowLeft data-icon="inline-start" />{t('agentSetup.back')}</Button>
            {step === 1 ? (
              <Button type="submit" data-testid="agent-setup-continue" disabled={continueDisabled}>{t('agentSetup.continue')}<ArrowRight data-icon="inline-end" /></Button>
            ) : <Button type="submit" data-testid="agent-setup-submit" disabled={submitDisabled}>
              {form.busy ? t(choice === 'key' ? 'agentSetup.sending' : 'common.saving') : t(choice === 'later' ? 'agentSetup.finishLater' : choice === 'subscription' && installLater ? 'agentSetup.addThenSignIn' : 'agentSetup.add')}
            </Button>}
        </div>
      </footer>
    </form>
  );
}
