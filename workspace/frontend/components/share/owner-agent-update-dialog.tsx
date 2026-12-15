'use client';

import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Spinner } from '@/components/ui/spinner';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { useT } from '@/lib/i18n';

/** What the owner pastes to their own agent: the request, and the owner link the agent reads the steps from. */
export function agentUpdatePrompt(template: string, ownerUrl: string): string {
  return template.replace('{link}', ownerUrl);
}

/** The owner link with its token hidden, for showing on screen (the copied text carries the real one). */
export function maskedOwnerLink(ownerUrl: string): string {
  return ownerUrl.replace(/([?&]token=)[^&#]+/, '$1••••••••');
}

/**
 * "Update with my agent", for the jam's owner: a sentence to paste to their own agent (Claude
 * Code, Codex, …). It carries the owner link; the agent reads how to update the jam at that link
 * and changes topics, files and details directly. The link is shown masked: this page may be on
 * a shared screen.
 */
export function OwnerAgentUpdateDialog({ open, onOpenChange, load }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  load: () => Promise<{ ownerUrl: string }>;
}) {
  const t = useT();
  const [ownerUrl, setOwnerUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const { isCopied, copyToClipboard } = useCopyToClipboard();

  useEffect(() => {
    if (!open) return;
    let stale = false;
    setFailed(false);
    load().then((got) => { if (!stale) setOwnerUrl(got.ownerUrl); }).catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [open, load]);

  const template = t('jamAgentUpdate.prompt');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-owner-agent-update={ownerUrl ? 'ready' : failed ? 'failed' : 'loading'}>
        <DialogHeader>
          <DialogTitle>{t('jamAgentUpdate.title')}</DialogTitle>
          <DialogDescription>{t('jamAgentUpdate.lead')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="grid grid-cols-[minmax(0,1fr)] gap-3">
          {failed ? <p className="text-sm text-destructive" role="alert">{t('jamAgentUpdate.loadFailed')}</p>
            : !ownerUrl ? <div className="grid place-items-center py-6"><Spinner /></div>
              : (
                <>
                  <p className="rounded-md border bg-muted/40 px-3 py-2.5 font-mono text-[12.5px] leading-relaxed break-words whitespace-pre-wrap" data-owner-agent-update-prompt="">
                    {agentUpdatePrompt(template, maskedOwnerLink(ownerUrl))}
                  </p>
                  <p className="text-xs text-muted-foreground">{t('jamAgentUpdate.private')}</p>
                </>
              )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('jamAgentUpdate.close')}</Button>
          <Button type="button" disabled={!ownerUrl} onClick={() => { if (ownerUrl) copyToClipboard(agentUpdatePrompt(template, ownerUrl)); }} data-owner-agent-update-copy="">
            {isCopied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
            {isCopied ? t('jamAgentUpdate.copied') : t('jamAgentUpdate.copy')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
