'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Link, Link2Off } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { Dialog, DialogContent, DialogHeader, DialogBody, DialogFooter, DialogTitle, DialogDescription } from '@/components/ui/responsive-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { workspaceApi } from '@/lib/api';
import { useWorkspace } from '@/lib/workspace-context';
import { useFormatters, useT } from '@/lib/i18n';
import type { ShareSummary } from '@/lib/types';
import { shareOrigin } from '@/lib/share-origin';
import { threadLink } from '@/lib/thread-link';
import { agentLabel } from '@/lib/helpers';
import { isSharedThreadName, showGuestLinkPanel } from '@/lib/guest-links';
import { GuestLinkPanel, useGuestLinks } from './guest-link-panel';

function ShareError({ message }: { message: string }) {
  return <Alert variant="destructive"><AlertDescription>{message}</AlertDescription></Alert>;
}

function snapshotUrl(share: ShareSummary) {
  return `${shareOrigin()}/share/${share.shareToken}`;
}

/** One snapshot that is still public: copy its link, or stop sharing it. */
function SnapshotRow({ share, onStopped }: { share: ShareSummary; onStopped: (id: string) => void }) {
  const t = useT();
  const { formatDateTime } = useFormatters();
  const copy = useCopyToClipboard();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const stop = async () => {
    setBusy(true); setFailed(false);
    try {
      await workspaceApi.deleteShare(share.id);
      onStopped(share.id);
    } catch {
      setFailed(true); setBusy(false);
    }
  };
  return (
    <li className="flex flex-col gap-2 rounded-lg border px-3 py-2" data-snapshot-row={share.id}>
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {t('shared.messageCount', { count: share.messageCount })}
          {share.createdAt && t('shared.sharedOn', { date: formatDateTime(share.createdAt) })}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => copy.copyToClipboard(snapshotUrl(share))} data-snapshot-copy="">
            {copy.isCopied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{copy.isCopied ? t('common.copied') : t('share.copyLink')}
          </Button>
          {!confirming && (
            <Button size="xs" variant="ghost" className="text-destructive" disabled={busy} onClick={() => setConfirming(true)} data-snapshot-stop="">
              <Link2Off data-icon="inline-start" />{t('share.snapshotStop')}
            </Button>
          )}
        </div>
      </div>
      {confirming && (
        <Alert role="alertdialog" className="flex flex-col gap-2">
          <AlertDescription>{t('share.snapshotStopConfirm')}</AlertDescription>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => void stop()} data-snapshot-stop-confirm="">
              {busy ? <Spinner data-icon="inline-start" /> : <Link2Off data-icon="inline-start" />}{t('share.snapshotStop')}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
          </div>
        </Alert>
      )}
      {failed && <ShareError message={t('share.snapshotStopFailed')} />}
    </li>
  );
}

export function ShareDialog({ open, onOpenChange, sessionId }: {
  open: boolean; onOpenChange: (open: boolean) => void; sessionId: string;
}) {
  const t = useT();
  const { workspace, sessions, agents } = useWorkspace();
  // A thread published by OpenAgents Share opens on its guest link.
  const defaultMode = isSharedThreadName(sessionId) ? 'guest' : 'thread';
  const [mode, setMode] = useState(defaultMode);
  const guestLinks = useGuestLinks(sessionId, open && !!workspace);
  const showGuest = showGuestLinkPanel(sessionId, guestLinks.links) && guestLinks.error !== 'forbidden';
  // Fall back to the thread link when the guest tab isn't available here.
  const activeMode = mode === 'guest' && !showGuest ? 'thread' : mode;
  const guestAgent = useMemo(() => {
    const participants = sessions?.find((s) => s.sessionId === sessionId)?.participants || [];
    const name = participants.find((p) => p && p !== '__no_response__');
    if (!name) return null;
    const agent = agents?.find((a) => a.agentName === name);
    return agent ? agentLabel(agent) : name;
  }, [sessions, agents, sessionId]);
  const [loading, setLoading] = useState(false);
  const [created, setCreated] = useState<ShareSummary | null>(null);
  const shareUrl = created ? snapshotUrl(created) : null;
  const [error, setError] = useState<string | null>(null);
  // This thread's snapshots that are still public, so they can be taken down.
  const [snapshots, setSnapshots] = useState<{ sessionId: string; list: ShareSummary[] | null; failed: boolean }>({ sessionId, list: null, failed: false });
  const requestVersion = useRef(0);
  const liveCopy = useCopyToClipboard();
  const snapshotCopy = useCopyToClipboard();
  const [liveUrl, setLiveUrl] = useState('');
  useEffect(() => {
    let active = true;
    setLiveUrl('');
    if (open && workspace) void workspaceApi.getThreadLink(sessionId).then(link => {
      if (active) setLiveUrl(threadLink(shareOrigin(), workspace.slug || workspace.workspaceId, link.id));
    }).catch(() => { if (active) setError(t('share.threadUnavailable')); });
    return () => { active = false; };
  }, [open, sessionId, workspace?.workspaceId]);
  useEffect(() => {
    let active = true;
    setSnapshots({ sessionId, list: null, failed: false });
    if (open && workspace) void workspaceApi.listShares(sessionId).then(list => {
      if (active) setSnapshots({ sessionId, list, failed: false });
    }).catch(() => { if (active) setSnapshots({ sessionId, list: null, failed: true }); });
    return () => { active = false; };
  }, [open, sessionId, workspace?.workspaceId]);
  const loaded = snapshots.sessionId === sessionId ? snapshots.list : null;
  // The one just created is listed even if the list was fetched before it existed.
  const activeSnapshots = loaded && created && !loaded.some(s => s.id === created.id) ? [created, ...loaded] : loaded;
  const snapshotsFailed = snapshots.sessionId === sessionId && snapshots.failed;
  const onStopped = (id: string) => {
    setSnapshots(prev => ({ ...prev, list: prev.list ? prev.list.filter(s => s.id !== id) : prev.list }));
    setCreated(prev => (prev && prev.id === id ? null : prev));
  };
  useEffect(() => {
    setMode(defaultMode); setCreated(null); setError(null); setLoading(false);
    ++requestVersion.current;
    return () => { ++requestVersion.current; };
  }, [open, sessionId]);
  const createShare = async () => {
    const version = ++requestVersion.current;
    setLoading(true); setError(null);
    try {
      const result = await workspaceApi.createShare(sessionId);
      if (version === requestVersion.current) setCreated(result);
    } catch (err) {
      if (version === requestVersion.current) setError(err instanceof Error ? err.message : t('share.createFailed'));
    } finally { if (version === requestVersion.current) setLoading(false); }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('share.title')}</DialogTitle>
          <DialogDescription>{t('share.chooseType')}</DialogDescription>
        </DialogHeader>
        <Tabs value={activeMode} onValueChange={setMode}>
          <DialogBody className="flex flex-col gap-4">
            <TabsList className="w-full">
              {showGuest && <TabsTrigger value="guest">{t('share.guestLink')}</TabsTrigger>}
              <TabsTrigger value="thread">{t('share.threadLink')}</TabsTrigger>
              <TabsTrigger value="snapshot">{t('share.snapshot')}</TabsTrigger>
            </TabsList>
            {showGuest && (
              <TabsContent value="guest" className="flex flex-col gap-3">
                <GuestLinkPanel channel={sessionId} agentName={guestAgent} links={guestLinks.links} error={guestLinks.error} setLinks={guestLinks.setLinks} />
              </TabsContent>
            )}
            <TabsContent value="thread" className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">{t('share.threadLinkHint')}</p>
              <Input aria-label={t('share.threadLink')} readOnly value={liveUrl} className="select-all" onFocus={e => e.target.select()} />
              {error && <ShareError message={error} />}
            </TabsContent>
            <TabsContent value="snapshot" className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">{t('collab.shareSnapshotHint')}</p>
              {shareUrl ? <Input aria-label={t('share.shareLink')} readOnly value={shareUrl} className="select-all" onFocus={e => e.target.select()} />
                : <Alert role="note" className="bg-muted/40"><AlertDescription>{t('share.snapshotNote')}</AlertDescription></Alert>}
              {error && <ShareError message={error} />}
              {activeSnapshots && activeSnapshots.length > 0 && (
                <div className="flex flex-col gap-1.5" data-snapshot-list="">
                  <span className="text-xs font-medium text-muted-foreground">{t('share.snapshotActive')}</span>
                  <ul className="flex flex-col gap-1.5">
                    {activeSnapshots.map(share => <SnapshotRow key={share.id} share={share} onStopped={onStopped} />)}
                  </ul>
                </div>
              )}
              {snapshotsFailed && <p className="text-xs text-muted-foreground">{t('share.snapshotListFailed')}</p>}
            </TabsContent>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>{t('common.close')}</Button>
            {activeMode === 'guest' ? null : activeMode === 'thread' ? (
              <Button disabled={!liveUrl} onClick={() => liveCopy.copyToClipboard(liveUrl)}>
                {liveCopy.isCopied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{liveCopy.isCopied ? t('common.copied') : t('share.copyThreadLink')}
              </Button>
            ) : shareUrl ? (
              <Button onClick={() => snapshotCopy.copyToClipboard(shareUrl)}>{snapshotCopy.isCopied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{snapshotCopy.isCopied ? t('common.copied') : t('share.copyLink')}</Button>
            ) : (
              <Button onClick={createShare} disabled={loading}>{loading ? <Spinner data-icon="inline-start" /> : <Link data-icon="inline-start" />}{loading ? t('share.creating') : t('share.createLink')}</Button>
            )}
          </DialogFooter>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
