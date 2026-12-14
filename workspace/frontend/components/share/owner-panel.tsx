'use client';

import { jamSignal } from '@/lib/jam-signal';
import { useEffect, useState } from 'react';
import { BookmarkPlus, Bot, Check, ChevronRight, Clock, Copy, ExternalLink, Eye, Globe, Lock, LogIn, MessageSquare, Plus, ShieldAlert, Users, X } from 'lucide-react';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { STRIP } from '@/components/chat/chat-view-banners';
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { EXPIRY_CHOICES, expiryForChoice, upsertLink, type ApprovalMode, type ExpiryChoice, type GuestLink, type GuestLinksClient, type LinkAccess } from '@/lib/guest-links';
import { useFormatters, useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { jamPath } from '@/lib/jam-host';
import type { GuestLinkSection } from './guest-link-dialog';
import { refusalMessage } from '@/components/chat/guest-link-panel';

/**
 * The guest page as guests see it, for the owner's preview: `/jam/<token>` on this
 * app (`/<token>` when the page is on the Jam host), with `?preview=1` (read only, no posting). The guest
 * link is either this app's own (`…/jam/<token>`) or the short Jam host's (`…/<token>`),
 * so the token is taken from the end of its path, never the path as it stands.
 */
export function guestPreviewUrl(linkUrl: string, origin = typeof window !== 'undefined' ? window.location.origin : ''): string {
  let path = linkUrl;
  try { path = new URL(linkUrl).pathname; } catch { /* already a path */ }
  const token = path.split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '';
  return `${origin}${jamPath(`/jam/${encodeURIComponent(token)}`)}?preview=1`;
}

const EXPIRY_KEY: Record<Exclude<ExpiryChoice, 'never'>, MessageKey> = { '1d': 'share.expiry1d', '7d': 'share.expiry7d', '30d': 'share.expiry30d' };

/**
 * The owner's "Sharing" block at the bottom of the owner page's sidebar,
 * like a condensed Google Docs share dialog: who can open it, how guests may
 * use the agent, the link's lifetime and guests — each line changes its
 * setting in place (the guest list opens the full settings) — plus Copy guest link and Preview, and a small "owner page" note.
 */
export function OwnerPanel({ link, guestCount, onOpenSettings, onPreview, saveCard, copyCard, client, setLinks }: {
  /** The live guest link, or null when it's off. */
  link: GuestLink | null;
  /** Where setting changes go; without it the lines only show the settings. */
  client?: GuestLinksClient;
  setLinks?: (update: (links: GuestLink[]) => GuestLink[]) => void;
  guestCount: number | null;
  onOpenSettings: (section: GuestLinkSection | null) => void;
  onPreview: () => void;
  /** The "not saved yet" / "saved" line under the block. */
  saveCard?: React.ReactNode;
  /** The jam's cloud copy (its state, pack and switch), above the sharing settings. */
  copyCard?: React.ReactNode;
}) {
  const t = useT();
  const { formatDateTime } = useFormatters();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 6000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
      jamSignal('guest_link_copied');
    } catch { /* clipboard blocked: the link settings show the URL to copy by hand */ }
  };

  const mode = link?.approvalMode ?? 'none';
  const invited = link?.access === 'invited';
  const canPost = !link || link.canPost;
  const [busy, setBusy] = useState<GuestLinkSection | null>(null);
  // false: fine; true: failed; a string: the server's reason for refusing the change.
  const [failed, setFailed] = useState<boolean | string>(false);

  // Each line changes its setting in place; the full settings stay one click away.
  const change = async (section: GuestLinkSection, action: (() => Promise<GuestLink>) | undefined) => {
    if (!link || !action || !setLinks) return null;
    setBusy(section); setFailed(false);
    try {
      const updated = await action();
      setLinks((previous) => upsertLink(previous, updated));
      return updated;
    } catch (error) {
      setFailed(refusalMessage(error) || true);
      return null;
    } finally {
      setBusy(null);
    }
  };
  const id = link?.id ?? '';
  const setAccess = async (value: LinkAccess) => {
    if (value === (link?.access ?? 'link')) return;
    const updated = await change('access', client?.updateAccess && (() => client.updateAccess!(id, value)));
    // Invite-only lets nobody in until someone is invited: open the invite box.
    if (updated && value === 'invited' && !updated.invitedEmails?.length) onOpenSettings('access');
  };
  // A picked lifetime ("1 day") becomes a date on the server; the line shows that date,
  // which stays true as time passes and when the full settings change it.
  const setExpiry = (choice: ExpiryChoice) => change('expiry', client && (() => client.updateExpiry(id, expiryForChoice(choice))));
  const expiryChoice: ExpiryChoice | 'custom' = link?.expiresAt ? 'custom' : 'never';
  const expiryLabel = !link ? t('shareJam.policyLinkOff')
    : expiryChoice === 'custom' ? t('shareJam.policyLinkExpires', { date: formatDateTime(link.expiresAt!) })
      : expiryChoice === 'never' ? t('shareJam.policyLinkNever') : t(EXPIRY_KEY[expiryChoice]);
  const editable = !!link && !!client && !!setLinks;

  const requestsLabel = mode === 'owner' ? t('shareJam.policyRequestsOwner') : mode === 'off' ? t('shareJam.policyRequestsOff') : t('shareJam.policyRequestsNone');
  const accessLabel = invited ? t('shareJam.policyAccessInvited') : link?.access === 'signed_in' ? t('shareJam.policyAccessSignedIn') : t('shareJam.policyAccessLink');
  const agentsOn = !!link?.allowGuestAgents && canPost;

  // Taller rows on touch screens (the phone Owner sheet): ~40px targets instead of 32.
  const rowClass = 'flex min-h-8 w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs max-lg:min-h-10 max-lg:text-sm [&_svg]:size-3.5 [&_svg]:shrink-0';
  const label = (icon: React.ReactNode, text: string) => <>
    <span className="text-muted-foreground">{icon}</span>
    <span className="shrink-0 text-muted-foreground">{text}</span>
  </>;
  const spinner = (section: GuestLinkSection) => busy === section && <Spinner className="text-muted-foreground" />;
  const menu = (section: GuestLinkSection, icon: React.ReactNode, text: string, value: string, shown: string,
    options: { value: string; label: string }[], onChange: (value: string) => void, disabled = false, tone?: 'warning') => (
    <li key={section} data-owner-policy-row={section}>
      <div className={rowClass}>
        {label(icon, text)}
        <span className="flex min-w-0 flex-1 items-center justify-end gap-1">
          {spinner(section)}
          {editable ? (
            <Select value={value} onValueChange={onChange} disabled={disabled || !!busy}>
              <SelectTrigger size="sm" aria-label={t('shareJam.policyChange', { setting: text })} data-owner-policy-control={section}
                className="h-6 min-w-0 max-w-full gap-1 border-transparent bg-transparent px-1.5 text-xs font-medium shadow-none hover:bg-sidebar-accent max-lg:h-9 max-lg:text-sm dark:bg-transparent [&_svg]:size-3.5">
                <SelectValue><span className="truncate" title={shown} data-owner-policy-value="">{shown}</span></SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                {options.map((option) => <SelectItem key={option.value} value={option.value} className="text-xs">{option.label}</SelectItem>)}
              </SelectContent>
            </Select>
          ) : (
            <span className={cn('truncate px-1.5 font-medium', tone === 'warning' && 'text-warning')} title={shown} data-owner-policy-value="">{shown}</span>
          )}
        </span>
      </div>
    </li>
  );
  const toggle = (section: GuestLinkSection, icon: React.ReactNode, text: string, on: boolean, shown: string,
    onChange: (on: boolean) => void, disabled = false) => (
    <li key={section} data-owner-policy-row={section}>
      <label className={cn(rowClass, editable && !disabled && 'cursor-pointer hover:bg-sidebar-accent')}>
        {label(icon, text)}
        <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 pr-1">
          {spinner(section)}
          <span className={cn('truncate text-muted-foreground', editable && 'sr-only')} data-owner-policy-value="">{shown}</span>
          {editable && <Switch size="sm" className="max-lg:scale-125" checked={on} disabled={disabled || !!busy} onCheckedChange={onChange}
            aria-label={text} data-owner-policy-control={section} />}
        </span>
      </label>
    </li>
  );

  const rows = [
    menu('access', invited ? <Lock /> : <Globe />, t('shareJam.policyAccess'), link?.access ?? 'link', accessLabel,
      client?.updateAccess ? [{ value: 'link', label: t('shareJam.policyAccessLink') }, { value: 'invited', label: t('shareJam.policyAccessInvited') }] : [],
      (value) => void setAccess(value as LinkAccess), !client?.updateAccess),
    menu('requests', <Bot />, t('shareJam.policyRequests'), mode, requestsLabel,
      [{ value: 'none', label: t('shareJam.policyRequestsNone') }, { value: 'owner', label: t('shareJam.policyRequestsOwner') }, { value: 'off', label: t('shareJam.policyRequestsOff') }],
      (value) => { if (value !== mode) void change('requests', client?.updateApprovalMode && (() => client.updateApprovalMode!(id, value as ApprovalMode))); },
      !client?.updateApprovalMode || !canPost),
    toggle('post', <MessageSquare />, t('shareJam.policyPost'), canPost, canPost ? t('shareJam.policyPostYes') : t('shareJam.policyPostNo'),
      (on) => void change('post', client?.updateCanPost && (() => client.updateCanPost!(id, on))), !client?.updateCanPost),
    toggle('agents', <Plus />, t('jamAgents.policyGuestAgents'), agentsOn, agentsOn ? t('jamAgents.policyGuestAgentsOn') : t('jamAgents.policyGuestAgentsOff'),
      (on) => void change('agents', client?.updateAllowGuestAgents && (() => client.updateAllowGuestAgents!(id, on))), !client?.updateAllowGuestAgents || !canPost),
    menu('expiry', <Clock />, t('shareJam.policyLink'), expiryChoice, expiryLabel,
      [...(expiryChoice === 'custom' ? [{ value: 'custom', label: expiryLabel }] : []),
        ...EXPIRY_CHOICES.map((choice) => ({ value: choice, label: choice === 'never' ? t('shareJam.policyLinkNever') : t(EXPIRY_KEY[choice]) }))],
      (value) => { if (value !== 'custom' && value !== expiryChoice) void setExpiry(value as ExpiryChoice); }, false, !link ? 'warning' : undefined),
    // The guest list needs room (names, Remove): it opens in the settings.
    <li key="guests">
      <button type="button" data-owner-policy-row="guests" onClick={() => onOpenSettings('guests')} title={t('shareJam.policyChange', { setting: t('shareJam.policyGuests') })}
        className={cn(rowClass, 'hover:bg-sidebar-accent focus-visible:bg-sidebar-accent focus-visible:outline-none')}>
        {label(<Users />, t('shareJam.policyGuests'))}
        <span className="min-w-0 flex-1 truncate text-right font-medium" data-owner-policy-value="">{guestCount === null ? '…' : String(guestCount)}</span>
        <ChevronRight className="text-muted-foreground/60" />
      </button>
    </li>,
  ];

  return (
    <div className="flex flex-col gap-2" data-owner-panel="">
      {copyCard}
      <div className="flex flex-col gap-2 rounded-xl border bg-background/70 p-2 shadow-xs">
        <div className="flex items-center justify-between gap-2 px-1 pt-0.5">
          <span className="text-xs font-medium text-sidebar-foreground/70">{t('shareJam.sharingHeading')}</span>
          {link && <Button type="button" variant="link" size="xs" className="h-auto px-0 text-xs text-muted-foreground" onClick={() => onOpenSettings(null)} data-owner-all-settings="">
            {t('shareJam.allSettings')}
          </Button>}
        </div>
        <ul className="flex flex-col" data-owner-policy="">{rows}</ul>
        {failed && <p role="alert" className="px-1 text-xs text-destructive" data-owner-policy-error="">{typeof failed === 'string' ? failed : t('share.guestLinkUpdateFailed')}</p>}
        {link ? (
          <div className="flex flex-col gap-1">
            <div className="flex gap-1.5">
              <Button size="sm" onClick={() => void copy()} className="min-w-0 flex-1" data-owner-copy-link="">
                {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}<span className="truncate">{copied ? t('shareJam.guestLinkCopied') : t('shareJam.copyGuestLink')}</span>
              </Button>
              <WithTooltip label={t('shareJam.previewAsGuest')}>
                <Button size="sm" variant="outline" className="shrink-0 bg-background" onClick={onPreview} data-owner-preview="">
                  <Eye data-icon="inline-start" />{t('shareJam.previewShort')}
                </Button>
              </WithTooltip>
            </div>
            {copied && (
              <Button size="xs" variant="link" className="h-auto self-center py-0.5 text-xs" onClick={onPreview} data-owner-see-guests="">
                {t('shareJam.seeWhatGuestsSee')}
              </Button>
            )}
          </div>
        ) : (
          <button type="button" className="rounded-md border border-dashed px-2.5 py-2 text-left text-xs text-muted-foreground hover:bg-sidebar-accent" onClick={() => onOpenSettings(null)} data-owner-no-link="">
            {t('shareJam.noLink')}
          </button>
        )}
        <WithTooltip label={t('shareJam.ownerPageHelp')}>
          <span className="flex min-w-0 items-center gap-1 px-1 text-[11px] text-warning" tabIndex={0} data-owner-note="">
            <ShieldAlert className="size-3 shrink-0" /><span className="truncate">{t('shareJam.ownerNote')}</span>
          </span>
        </WithTooltip>
      </div>
      {saveCard}
    </div>
  );
}

/**
 * Next to the sharing block: the jam isn't in an account yet (lose the link,
 * lose the jam) with a way to save it — or a quiet "saved" line.
 */
export function SaveCard({ saved, signedIn, onSave }: { saved: boolean; signedIn: boolean; onSave: () => void }) {
  const t = useT();
  if (saved) {
    return (
      <p className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground" data-owner-saved="">
        <Check className="size-3.5 text-success" />{t('shareJam.savedLine')} ·{' '}
        <a href="/jams" className="font-medium text-foreground underline-offset-2 hover:underline">{t('jams.myJams')}</a>
      </p>
    );
  }
  return (
    <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/5 py-1 pr-1 pl-2.5" data-owner-not-saved="">
      <WithTooltip label={t('shareJam.notSavedBody')}>
        <span className="min-w-0 flex-1 truncate text-xs" tabIndex={0}>
          {t('shareJam.notSavedShort')}<span className="sr-only">. {t('shareJam.notSavedBody')}</span>
        </span>
      </WithTooltip>
      <Button size="xs" variant="outline" className="shrink-0 bg-background" onClick={onSave} data-owner-save="">
        {signedIn ? <BookmarkPlus data-icon="inline-start" /> : <LogIn data-icon="inline-start" />}
        {signedIn ? t('shareJam.saveToJamsShort') : t('shareJam.signInToSave')}
      </Button>
    </div>
  );
}

/** Remembered per jam in this browser: a dismissed banner stays dismissed. */
export function useDismissed(key: string): [boolean, () => void] {
  const [dismissed, setDismissed] = useState(() => {
    try { return typeof window !== 'undefined' && window.localStorage.getItem(key) === '1'; } catch { return false; }
  });
  const dismiss = () => {
    setDismissed(true);
    try { window.localStorage.setItem(key, '1'); } catch { /* memory only */ }
  };
  return [dismissed, dismiss];
}

/** A dismissible strip at the top of the conversation. */
export function DismissibleStrip({ icon, children, action, onDismiss, tone = 'muted', className, ...rest }: {
  icon: React.ReactNode;
  children: React.ReactNode;
  action?: React.ReactNode;
  onDismiss: () => void;
  tone?: 'muted' | 'warning';
  className?: string;
} & Record<`data-${string}`, string>) {
  const t = useT();
  return (
    <Alert role="status" className={cn(STRIP, tone === 'warning' ? 'border-warning/30 bg-warning/10 text-warning' : 'bg-muted/40', className)} {...rest}>
      {icon}
      <AlertDescription className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 pr-6 text-xs', tone === 'warning' ? 'text-warning' : 'text-foreground/80')}>
        <span className="min-w-0">{children}</span>
        {action}
      </AlertDescription>
      <AlertAction>
        <Button variant="ghost" size="icon-xs" onClick={onDismiss} aria-label={t('shareJam.dismiss')} data-strip-dismiss=""><X /></Button>
      </AlertAction>
    </Alert>
  );
}

/** A live, scaled-down guest page (read-only preview) with "Open in new tab". */
export function GuestPreviewDialog({ open, onOpenChange, url, inviteOnly = false }: { open: boolean; onOpenChange: (open: boolean) => void; url: string | null; inviteOnly?: boolean }) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl" data-guest-preview-dialog="">
        <DialogHeader>
          <DialogTitle>{t('shareJam.previewTitle')}</DialogTitle>
          <DialogDescription data-guest-preview-label="">{inviteOnly ? t('shareJam.previewInviteOnly') : t('shareJam.previewBody')}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {url && (
            <div className="relative h-[60vh] w-full overflow-hidden rounded-lg border bg-muted sm:h-[540px]">
              {/* Rendered at desktop size and scaled down on wide screens; full size on phones. */}
              <iframe
                src={url}
                title={t('shareJam.previewTitle')}
                sandbox="allow-scripts allow-same-origin"
                className="absolute top-0 left-0 h-full w-full border-0 bg-background sm:h-[166.67%] sm:w-[166.67%] sm:origin-top-left sm:scale-[0.6]"
                data-guest-preview-frame=""
              />
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('common.close')}</Button>
          {url && <Button asChild><a href={url} target="_blank" rel="noopener noreferrer" data-guest-preview-open=""><ExternalLink data-icon="inline-start" />{t('shareJam.openInNewTab')}</a></Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

