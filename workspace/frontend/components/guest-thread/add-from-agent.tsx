'use client';

import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Spinner } from '@/components/ui/spinner';
import { useT } from '@/lib/i18n';

/** The sentence a person pastes into their own agent's session to add to this jam. */
export interface AddSentence { sentence: string; url: string; expiresInSeconds: number }
export interface AddFromAgent {
  /** Asks the server for a fresh sentence (it carries a one-hour code tied to this person). */
  request: () => Promise<AddSentence>;
  /** The owner can also have their agent update what the jam's agent knows. */
  owner?: boolean;
}

/**
 * "Add from my agent": one sentence to paste into the person's own agent. The agent prepares
 * new topics and files, the person reviews them on a private page, and only then are they added.
 */
export function AddFromAgentDialog({ open, onOpenChange, action }: { open: boolean; onOpenChange: (open: boolean) => void; action: AddFromAgent }) {
  const t = useT();
  const [sentence, setSentence] = useState<AddSentence | null>(null);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setSentence(null); setFailed(false); setCopied(false);
    action.request().then((got) => { if (live) setSentence(got); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, attempt]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-add-from-agent-dialog="">
        <DialogHeader>
          <DialogTitle>{t('jamAdd.dialogTitle')}</DialogTitle>
          <DialogDescription>{t(action.owner ? 'jamAdd.dialogLeadOwner' : 'jamAdd.dialogLead')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-2">
          {failed ? (
            <div className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 text-destructive" role="alert">{t('jamAdd.dialogFailed')}</span>
              <Button size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>{t('jams.retry')}</Button>
            </div>
          ) : !sentence ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground"><Spinner />{t('common.loading')}</div>
          ) : (
            <>
              <div className="flex items-start gap-2 rounded-lg border bg-muted/40 p-3">
                <code className="min-w-0 flex-1 break-words font-mono text-xs leading-5" data-add-from-agent-sentence="">{sentence.sentence}</code>
                <Button size="xs" variant="outline" onClick={() => {
                  void navigator.clipboard?.writeText(sentence.sentence).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }).catch(() => {});
                }} data-add-from-agent-copy="">
                  {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{copied ? t('jamAdd.copied') : t('jamAdd.copy')}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">{t('jamAdd.dialogExpires')}</p>
            </>
          )}
        </DialogBody>
        <DialogFooter><Button onClick={() => onOpenChange(false)}>{t('common.done')}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
