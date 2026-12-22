'use client';

/**
 * Imperative, promise-based replacements for the browser-native window.confirm /
 * window.prompt — which render as ugly OS/webview popups (especially inside the
 * WeChat in-app browser). Backed by the responsive Dialog, so they show as a
 * centered dialog on desktop and a bottom drawer on mobile.
 *
 *   const confirm = useConfirm();
 *   if (!(await confirm({ title: '...', destructive: true }))) return;
 *
 *   const prompt = usePrompt();
 *   const name = await prompt({ title: '...', placeholder: '...' });
 *   if (name == null) return; // cancelled
 *
 *   const promptWithChoice = usePromptWithChoice(); // a prompt plus one dropdown
 *   const answer = await promptWithChoice({ title: '...', choice: { label, options, defaultValue } });
 *   if (!answer) return; // else answer.value and answer.choice
 */

import * as React from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/responsive-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useT } from '@/lib/i18n';

interface ConfirmOptions {
  title: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
}

interface PromptOptions {
  title: string;
  description?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmText?: string;
  cancelText?: string;
  /**
   * Checked on every keystroke; a returned message blocks submit and shows
   * under the input. Catching a name clash here rather than in the caller's
   * error handler keeps the answer instant instead of a round trip away.
   */
  validate?: (value: string) => string | null;
  /** One dropdown under the input, for a setting that goes with the name. */
  choice?: PromptChoice;
}

interface PromptChoice {
  label: string;
  options: { value: string; label: string }[];
  defaultValue: string;
}

interface PromptWithChoiceResult {
  value: string;
  choice: string;
}

type Pending =
  | ({ kind: 'confirm' } & ConfirmOptions)
  | ({ kind: 'prompt' } & PromptOptions);

interface DialogsApi {
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  prompt: (opts: PromptOptions) => Promise<string | null>;
  promptWithChoice: (opts: PromptOptions & { choice: PromptChoice }) => Promise<PromptWithChoiceResult | null>;
}

const DialogsContext = React.createContext<DialogsApi | null>(null);

export function useConfirm() {
  const ctx = React.useContext(DialogsContext);
  if (!ctx) throw new Error('useConfirm must be used within <DialogsProvider>');
  return ctx.confirm;
}

export function usePrompt() {
  const ctx = React.useContext(DialogsContext);
  if (!ctx) throw new Error('usePrompt must be used within <DialogsProvider>');
  return ctx.prompt;
}

export function usePromptWithChoice() {
  const ctx = React.useContext(DialogsContext);
  if (!ctx) throw new Error('usePromptWithChoice must be used within <DialogsProvider>');
  return ctx.promptWithChoice;
}

export function DialogsProvider({ children }: { children: React.ReactNode }) {
  const t = useT();
  const [pending, setPending] = React.useState<Pending | null>(null);
  const [value, setValue] = React.useState('');
  const [choice, setChoice] = React.useState('');
  // Read when the dialog settles; state would be one render behind.
  const choiceRef = React.useRef('');
  const choiceId = React.useId();
  const resolverRef = React.useRef<((result: boolean | string | null) => void) | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  // Focus (and pre-select, so typing replaces the old value) once the dialog is
  // up. Deferring a frame lets Radix finish its own focus management first —
  // a dropdown menu that triggered this prompt restores focus to its trigger as
  // it closes, which would otherwise steal focus straight back from the input.
  React.useEffect(() => {
    if (pending?.kind !== 'prompt') return;
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [pending]);

  const settle = React.useCallback((result: boolean | string | null) => {
    resolverRef.current?.(result);
    resolverRef.current = null;
    setPending(null);
  }, []);

  const confirm = React.useCallback(
    (opts: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        resolverRef.current = resolve as (r: boolean | string | null) => void;
        setPending({ kind: 'confirm', ...opts });
      }),
    [],
  );

  const prompt = React.useCallback(
    (opts: PromptOptions) =>
      new Promise<string | null>((resolve) => {
        resolverRef.current = resolve as (r: boolean | string | null) => void;
        setValue(opts.defaultValue ?? '');
        choiceRef.current = opts.choice?.defaultValue ?? '';
        setChoice(choiceRef.current);
        setPending({ kind: 'prompt', ...opts });
      }),
    [],
  );

  const promptWithChoice = React.useCallback(
    async (opts: PromptOptions & { choice: PromptChoice }) => {
      const answer = await prompt(opts);
      return answer == null ? null : { value: answer, choice: choiceRef.current };
    },
    [prompt],
  );

  const api = React.useMemo<DialogsApi>(() => ({ confirm, prompt, promptWithChoice }), [confirm, prompt, promptWithChoice]);

  // Cancel-on-dismiss resolves to the "declined" value for each kind.
  const cancelResult = pending?.kind === 'prompt' ? null : false;

  const handleOpenChange = (open: boolean) => {
    if (!open) settle(cancelResult);
  };

  // An empty name is a no-op the caller would silently swallow, so it counts as
  // invalid here and the button says so by staying disabled.
  const promptError =
    pending?.kind === 'prompt' && value.trim() ? pending.validate?.(value.trim()) ?? null : null;
  const canSubmit = pending?.kind !== 'prompt' || (Boolean(value.trim()) && !promptError);

  const submit = () => {
    if (!canSubmit) return;
    if (pending?.kind === 'prompt') settle(value);
    else settle(true);
  };

  return (
    <DialogsContext.Provider value={api}>
      {children}
      <Dialog open={!!pending} onOpenChange={handleOpenChange}>
        {/* Sized like the nova AlertDialog: two short lines and two buttons
            don't need the full dialog width, and no close X — the footer
            already says how to back out. */}
        {pending && (
          <DialogContent className="sm:max-w-md" showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{pending.title}</DialogTitle>
              {pending.description && (
                <DialogDescription>{pending.description}</DialogDescription>
              )}
            </DialogHeader>

            {pending.kind === 'prompt' && (
              <DialogBody>
                <Input
                  ref={inputRef}
                  value={value}
                  placeholder={pending.placeholder}
                  aria-invalid={Boolean(promptError)}
                  onChange={(e) => setValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      submit();
                    }
                  }}
                />
                {/* Reserve the line so the footer doesn't jump the moment a
                    name turns out to be taken. */}
                <p className="mt-2 min-h-4 text-xs text-destructive" role={promptError ? 'alert' : undefined}>
                  {promptError}
                </p>
                {pending.choice && (
                  <div className="mt-1 flex flex-col gap-2">
                    <Label htmlFor={choiceId}>{pending.choice.label}</Label>
                    <Select
                      value={choice}
                      onValueChange={(next) => { choiceRef.current = next; setChoice(next); }}
                    >
                      <SelectTrigger id={choiceId} className="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {pending.choice.options.map((o) => (
                            <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </DialogBody>
            )}

            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => settle(cancelResult)}
              >
                {/* Callers name their confirm action but almost never pass
                    cancelText, so this fallback IS the cancel button in
                    nearly every dialog — a literal here left each one
                    half-translated. */}
                {pending.cancelText ?? t('common.cancel')}
              </Button>
              <Button
                variant={pending.kind === 'confirm' && pending.destructive ? 'destructive' : 'default'}
                disabled={!canSubmit}
                onClick={submit}
              >
                {pending.confirmText ?? (pending.kind === 'prompt' ? t('common.ok') : t('common.confirm'))}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </DialogsContext.Provider>
  );
}
