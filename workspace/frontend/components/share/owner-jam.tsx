'use client';

import { AnswerModeRow, ForkSettingRow, PublishButton } from './jam-fork-publish';
import { askKeptFor, dropAskFor, type JamPublicState, type JamResponseMode } from '@/lib/jam-fork';
import { ownerCommentsClient } from '@/lib/jam-comments';
import { resendVerificationEmail } from '@/lib/account-api';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BookmarkPlus, ChevronRight, ExternalLink, Pencil, ShieldAlert } from 'lucide-react';
import type { PinnedArtifact } from '@/lib/guest-thread-api';
import { DismissibleStrip, GuestPreviewDialog, OwnerPanel, SaveCard, guestPreviewUrl, useDismissed } from './owner-panel';
import { OwnerCopyCard, ownerCopyClient } from './owner-copy';
import { OwnerAgentPlace, agentPlaceClient } from './owner-agent-place';
import { OwnerDetailsDialog } from './owner-details-dialog';
import { OwnerAgentUpdateDialog } from './owner-agent-update-dialog';
import { useGuestLinks } from '@/components/chat/guest-link-panel';
import { GuestLinkState } from '@/components/guest-thread/guest-link-state';
import { GuestThreadView } from '@/components/guest-thread/guest-thread-view';
import { useOwnerJam } from '@/components/guest-thread/use-owner-jam';
import { Button } from '@/components/ui/button';
import { agentDisplayName, newPendingSend } from '@/lib/guest-thread';
import { Spinner } from '@/components/ui/spinner';
import { useT } from '@/lib/i18n';
import { forgetOwnerToken, recallOwnerToken } from '@/lib/owner-token';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { goToCentralLogin, goToCentralLogout } from '@/lib/auth-redirects';
import { claimShare, fetchJamCredits, fetchJamDetails, fetchOwnerLink, saveJamDetails, pinJamArtifact, jamGuestLinksClient, jamToThreadInfo, threadPath, requestAddCode } from '@/lib/jam-api';
import { isCloudCopy } from '@/lib/guest-thread';
import { liveLink } from '@/lib/guest-links';
import { jamResourceSource } from '@/lib/share-resources';
import { GuestLinkDialog, type GuestLinkSection } from './guest-link-dialog';
import { AddAgentDialog } from '@/components/guest-thread/add-agent-dialog';
import { ConnectAgentDialog } from '@/components/guest-thread/connect-agent-dialog';
import { mintOwnerAgentCode } from '@/lib/jam-pairing';

/**
 * The owner can connect another of their agents to the jam: from the "+" beside who is here in
 * the header, and from the Agents tab.
 */
const OWNER_CAN_ADD_AGENTS = true;
import { KeepConversationDialog, takeKeepIntent } from './keep-conversation-dialog';

/**
 * The owner link's single-jam view: the shared thread as guests see it,
 * with the owner posting as "You", the guest link controls, and "Keep this
 * conversation" instead of the full workspace UI.
 */
export function OwnerJam({ slug, token, navigate }: { slug: string; token: string; navigate?: (href: string) => void }) {
  // Back from signing in, the address has no token (it never went to the login site): the one
  // kept in this browser opens the jam until the account does.
  const [resolved, setResolved] = useState<string | null>(token || null);
  useEffect(() => { if (!token) setResolved(recallOwnerToken(slug)); }, [slug, token]);
  if (resolved === null) return <GuestLinkState state="loading" variant="owner" />;
  return <OwnerJamView slug={slug} token={resolved} navigate={navigate} />;
}

function OwnerJamView({ slug, token, navigate }: { slug: string; token: string; navigate?: (href: string) => void }) {
  const t = useT();
  const { user, idToken, loading, signIn, signOut } = useOpenAgentsAuth();
  const idTokenRef = useRef(idToken);
  idTokenRef.current = idToken;
  const getIdToken = useCallback(() => idTokenRef.current, []);
  // A signed-in owner opens their jam without the owner link's token.
  const jam = useOwnerJam(slug, token, { idToken: getIdToken, signedIn: !!user && !!idToken, ready: !loading });
  const [keepOpen, setKeepOpen] = useState(false);
  /** The sign-in prompt for an owner who asks a cloud copy while signed out. */
  const [askSignIn, setAskSignIn] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkFocus, setLinkFocus] = useState<GuestLinkSection | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [agentUpdateOpen, setAgentUpdateOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [expiryNoted, setExpiryNoted] = useState(false);
  const openConnect = useCallback(() => setConnectOpen(true), []);
  const mintCode = useCallback(() => mintOwnerAgentCode(jam.creds), [jam.creds]);
  const commentsClient = useMemo(() => ownerCommentsClient(jam.creds), [jam.creds]);
  // Publishing and forking: what the server last said, or what a click here just changed.
  const [publicOverride, setPublicOverride] = useState<JamPublicState | null>(null);
  const [answerMode, setAnswerMode] = useState<JamResponseMode | null>(null);
  const [guestCount, setGuestCount] = useState<number | null>(null);
  const [savedHere, setSavedHere] = useState(false);
  const [phoneWarned, dismissPhoneWarning] = useDismissed(`oa-owner-warned:${slug}`);
  const [saveNudged, dismissSaveNudge] = useDismissed(`oa-owner-save-nudge:${slug}`);
  /** The artifact the owner has open, ahead of the server (guests see it open). */
  const [pinOverride, setPinOverride] = useState<PinnedArtifact | null | undefined>(undefined);
  const [leadOffOverride, setLeadOffOverride] = useState<boolean | undefined>(undefined);
  const pinTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (pinTimer.current) clearTimeout(pinTimer.current); }, []);

  const data = jam.jam;
  const threadName = data?.thread.name ?? '';
  const claimed = !!data?.share?.claimed || savedHere;
  const kept = !!data?.share?.keptAsWorkspace;
  const linksClient = useMemo(() => jamGuestLinksClient(jam.creds), [jam.creds]);
  const resourceSource = useMemo(() => jamResourceSource(jam.creds), [jam.creds]);
  // Only a jam whose agent is a cloud copy has the "Cloud copy" block (and its calls).
  const hasCopy = !!data?.agents.some((agent) => isCloudCopy(agent));
  const copyClient = useMemo(() => (hasCopy ? ownerCopyClient(jam.creds) : null), [hasCopy, jam.creds]);
  // Where the jam's one agent runs, with the switch between the owner's computer and the cloud.
  const loadDetails = useCallback(() => fetchJamDetails(jam.creds), [jam.creds]);
  const loadOwnerLink = useCallback(() => fetchOwnerLink(jam.creds), [jam.creds]);
  const saveDetails = useCallback((changes: Parameters<typeof saveJamDetails>[1]) => saveJamDetails(jam.creds, changes), [jam.creds]);
  const placeClient = useMemo(() => (jam.status === 'ready' ? agentPlaceClient(jam.creds) : null), [jam.status, jam.creds]);
  // The owner pays for their own requests to the copy, from their signed-in account's credits.
  // "Add from my agent": the owner's own agent adds new topics and files, or updates what the jam's agent knows.
  const addFromAgent = useMemo(() => ({ request: () => requestAddCode(jam.creds), owner: true }), [jam.creds]);
  const loadCredits = useCallback(async () => {
    const bearer = idTokenRef.current;
    return bearer ? fetchJamCredits(bearer) : null;
    // A new identity when the sign-in arrives or goes, so the line reads again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!idToken]);
  const guestLinks = useGuestLinks(threadName, jam.status === 'ready' && !!threadName, linksClient);
  // The approval mode follows the link as changed in the dialog, before the jam refreshes.
  const currentLink = guestLinks.links ? liveLink(guestLinks.links) : null;
  // Free questions of a jam nobody signed in to: what the server last said, less what was asked since.
  const freeFromServer = data?.freeQuestions?.left;
  const [freeSent, setFreeSent] = useState(0);
  useEffect(() => { setFreeSent(0); }, [freeFromServer]);
  const freeLeft = Math.max(0, (freeFromServer ?? 0) - freeSent);
  const info = useMemo(() => {
    if (!data) return null;
    const base = { ...jamToThreadInfo(data), forkedFrom: data.share?.forkedFrom ?? null,
      ...(data.freeQuestions ? { freeQuestions: { limit: data.freeQuestions.limit, left: freeLeft } } : {}) };
    const pinned = pinOverride === undefined ? base : { ...base, pinnedArtifact: pinOverride };
    const withPin = leadOffOverride === undefined ? pinned : { ...pinned, leadOff: leadOffOverride };
    return currentLink ? { ...withPin, approvalMode: currentLink.approvalMode ?? 'none', guestsCanPost: currentLink.canPost } : withPin;
  }, [data, currentLink, pinOverride, leadOffOverride, freeLeft]);

  // How many guests there are (for the owner panel); again after the settings close.
  useEffect(() => {
    if (jam.status !== 'ready' || !threadName || linkOpen || !linksClient.listGuests) return;
    let active = true;
    linksClient.listGuests(threadName)
      .then((list) => { if (active) setGuestCount(list.filter((g) => !g.removed).length); })
      .catch(() => {});
    return () => { active = false; };
  }, [jam.status, threadName, linkOpen, linksClient]);

  // What the owner opens is what guests see open; settle quick open/close flips first.
  const changePin = useCallback((ref: PinnedArtifact | null | 'none') => {
    setPinOverride(ref === 'none' ? null : ref);
    // "Don't show to guests" also stops the jam's main artifact opening by itself; showing one again undoes that.
    if (ref === 'none') setLeadOffOverride(true); else if (ref) setLeadOffOverride(false);
    if (pinTimer.current) clearTimeout(pinTimer.current);
    pinTimer.current = setTimeout(() => { void pinJamArtifact(jam.creds, ref).catch(() => {}); }, 500);
  }, [jam.creds]);

  // Back from signing in to keep it: reopen the dialog on the choice step.
  useEffect(() => {
    if (loading || !user || !idToken || jam.status !== 'ready' || kept) return;
    if (takeKeepIntent(slug)) setKeepOpen(true);
  }, [loading, user, idToken, jam.status, kept, slug]);

  // "Sign in to claim" on the created page opens this page with #claim: go straight to the
  // sign-in. Back here signed in, the jam is claimed by the effect below, with nothing to click.
  const claimAsked = useRef(false);
  useEffect(() => {
    if (loading || claimAsked.current || typeof window === 'undefined' || window.location.hash !== '#claim') return;
    claimAsked.current = true;
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    if (!user) goToCentralLogin(() => { void signIn(); });
  }, [loading, user, signIn]);

  // Signed in on the owner page: the jam belongs to that account, with nothing to click. (A jam
  // made before signing in has no account until now; the first account to open it keeps it.)
  const autoSaved = useRef(false);
  const unclaimed = jam.status === 'ready' && !!jam.jam && !jam.jam.share?.claimed && !jam.jam.share?.keptAsWorkspace;
  useEffect(() => {
    if (loading || !user || !idToken || !unclaimed || autoSaved.current) return;
    autoSaved.current = true;
    claimShare({ ...jam.creds }, idToken).then(() => { setSavedHere(true); forgetOwnerToken(slug); void jam.refresh(); }).catch(() => { /* the card still offers it */ });
  }, [loading, user, idToken, unclaimed]); // eslint-disable-line react-hooks/exhaustive-deps

  // "Ask privately": the message typed in the published jam this one was forked from. It is sent
  // here, as this person's first request, as soon as their copy of the agent is ready.
  const [pendingAsk, setPendingAsk] = useState<{ text: string; failed: boolean } | null>(null);
  useEffect(() => { const kept = askKeptFor(slug); if (kept) setPendingAsk({ text: kept, failed: false }); }, [slug]);
  const sendRef = useRef(jam.send);
  sendRef.current = jam.send;
  const refreshRef = useRef(jam.refresh);
  refreshRef.current = jam.refresh;
  const askAgent = data?.agents[0]?.name ?? '';
  useEffect(() => {
    // Signed in, or with no account in a jam nobody signed in to yet (its agent answers the free questions).
    if (!pendingAsk || pendingAsk.failed || jam.status !== 'ready' || !copyClient || loading || (!idToken && !unclaimed)) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = async () => {
      try {
        const copy = await copyClient.load();
        if (!live) return;
        if (copy?.status === 'ready') {
          dropAskFor(slug);
          setPendingAsk(null);
          const text = pendingAsk.text;
          sendRef.current(newPendingSend(askAgent && !text.includes(`@${askAgent}`) ? `@${askAgent} ${text}` : text));
          if (!idToken) setFreeSent((n) => n + 1);
          void refreshRef.current();   // the agent's line says it is ready now, not up to half a minute later
          return;
        }
        if (copy?.status === 'failed') { dropAskFor(slug); setPendingAsk({ text: pendingAsk.text, failed: true }); return; }
      } catch { /* try again */ }
      timer = setTimeout(() => { void check(); }, 1500);
    };
    void check();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [pendingAsk, jam.status, copyClient, loading, idToken, unclaimed, slug, askAgent]);

  if (jam.status === 'moved') {
    const href = jam.movedTo ? threadPath(jam.movedTo.slug, jam.movedTo.channel) : null;
    return <GuestLinkState state="moved" variant="owner" movedHref={href} />;
  }
  if (jam.status !== 'ready' || !info || !data) {
    return <GuestLinkState state={jam.status === 'ready' ? 'loading' : jam.status} variant="owner" onRetry={() => { void jam.reload(); }} />;
  }

  const firstAgent = data.agents[0] ?? null;
  const publicState: JamPublicState = { ...data.share, ...(publicOverride ?? {}) };
  const changePublic = (next: JamPublicState) => { setPublicOverride(next); void jam.refresh(); };
  const signedIn = !!user && !!idToken;
  const openSettings = (section: GuestLinkSection | null) => { setLinkFocus(section); setLinkOpen(true); };
  const openPreview = () => { setLinkOpen(false); setPreviewOpen(true); };
  // Signed in: one click saves it to their jams. Signed out: the keep dialog asks to sign in first.
  const save = async () => {
    if (!signedIn || !idToken) { setKeepOpen(true); return; }
    try {
      await claimShare({ ...jam.creds }, idToken);
      setSavedHere(true);
      void jam.refresh();
    } catch {
      setKeepOpen(true);
    }
  };
  // A cloud copy answers on the asker's credits, so it can't answer someone who isn't signed in,
  // beyond the free questions of a jam nobody signed in to yet. Past those the page asks to sign
  // in first and keeps what was typed (as it does for a guest).
  const asksCopy = (content: string) => hasCopy && ((data.thread.responseMode ?? 'proactive') === 'proactive'
    || data.agents.some((agent) => content.includes(`@${agent.name}`)));
  const send: typeof jam.send = (pending) => {
    if (!signedIn && asksCopy(pending.content)) {
      if (freeLeft <= 0) { setAskSignIn(true); return 'needs-name'; }
      setFreeSent((n) => n + 1);
    }
    return jam.send(pending);
  };
  const ownerPanel = (
    <OwnerPanel link={currentLink} guestCount={guestCount} onOpenSettings={openSettings} onPreview={openPreview}
      client={linksClient} setLinks={guestLinks.setLinks} copyCard={<>
        {!kept && (
          <button type="button" onClick={() => setDetailsOpen(true)} data-owner-details-open=""
            className="flex min-h-9 w-full items-center gap-2 rounded-xl border bg-background/70 px-3 py-1.5 text-left text-xs shadow-xs hover:bg-sidebar-accent focus-visible:bg-sidebar-accent focus-visible:outline-none max-lg:min-h-11 max-lg:text-sm [&_svg]:size-3.5 [&_svg]:shrink-0">
            <Pencil className="text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{t('jamDetails.open')}</span>
              <span className="block truncate text-muted-foreground">{t('jamDetails.openHint')}</span>
            </span>
            <ChevronRight className="text-muted-foreground/60" />
          </button>
        )}
        <OwnerAgentPlace key={hasCopy ? 'cloud' : 'local'} client={placeClient} agentName={firstAgent ? agentDisplayName(firstAgent) : ''} onMoved={() => { void jam.refresh(); }} onConnect={openConnect}
          sealedFrom={data?.share?.sealed ? (data.share.forkedFrom?.owner ?? '') : undefined} />
        <OwnerCopyCard client={copyClient} />
      </>}
      saveCard={kept ? null : <SaveCard saved={claimed} signedIn={signedIn} onSave={() => void save()} />} />
  );
  // Phone: a one-time warning that this is the owner's link; then the save nudge. Desktop has the
  // save card in the sidebar (and Keep in the header), so a third save prompt up top is only noise.
  // A page made the fast way: what the safety check found in its files. Only the owner sees the page so far.
  const unsafe = (data?.page?.safety ?? []).filter((entry) => entry.findings.length > 0);
  const topBanner = (
    <>
      {unsafe.length > 0 && (
        <Alert role="status" className="rounded-none border-x-0 border-t-0 border-warning/40 bg-warning/10 text-[13px]" data-page-safety="">
          <ShieldAlert className="text-warning" />
          <AlertDescription className="text-foreground">
            <span className="font-medium">{t('jamPage.safetyTitle', { files: unsafe.map((entry) => entry.file).join(', ') })}</span>{' '}
            {unsafe.flatMap((entry) => entry.findings).slice(0, 3).map((f) => [f.type, f.masked].filter(Boolean).join(' ')).filter(Boolean).join(' · ')}
            {'. '}{t(data?.page?.held ? 'jamPage.safetyHeld' : 'jamPage.safetyBody')}
          </AlertDescription>
        </Alert>
      )}
      {data?.page?.expiresAt && !claimed && !expiryNoted && (
        <DismissibleStrip icon={<BookmarkPlus />} onDismiss={() => setExpiryNoted(true)} data-page-expiry=""
          action={<Button size="xs" variant="outline" className="bg-background" onClick={() => void save()}>{signedIn ? t('shareJam.saveToJamsShort') : t('shareJam.signInToSave')}</Button>}>
          {t('jamPage.expires', { date: new Date(data.page.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) })}
        </DismissibleStrip>
      )}
      {pendingAsk && (
        <DismissibleStrip tone={pendingAsk.failed ? 'warning' : 'muted'} icon={pendingAsk.failed ? <ShieldAlert /> : <Spinner />}
          onDismiss={() => { dropAskFor(slug); setPendingAsk(null); }} data-owner-pending-ask={pendingAsk.failed ? 'failed' : 'waiting'}>
          {pendingAsk.failed
            ? t('jamFork.pendingAskFailed', { agent: firstAgent ? agentDisplayName(firstAgent) : '', text: pendingAsk.text })
            : t('jamFork.pendingAsk', { agent: firstAgent ? agentDisplayName(firstAgent) : '' })}
        </DismissibleStrip>
      )}
      {!phoneWarned && (
        <DismissibleStrip tone="warning" icon={<ShieldAlert />} onDismiss={dismissPhoneWarning} className="lg:hidden" data-owner-phone-warning="">
          {t('shareJam.phoneWarning')}
        </DismissibleStrip>
      )}
      {!claimed && !kept && !saveNudged && (
        <DismissibleStrip icon={<BookmarkPlus />} onDismiss={dismissSaveNudge} className={phoneWarned ? 'lg:hidden' : 'hidden'} data-owner-save-strip=""
          action={<Button size="xs" variant="outline" className="bg-background" onClick={() => void save()}>{signedIn ? t('shareJam.saveToJamsShort') : t('shareJam.signInToSave')}</Button>}>
          <strong className="font-medium">{t('shareJam.notSaved')}.</strong> {t('shareJam.notSavedBody')}
        </DismissibleStrip>
      )}
    </>
  );
  const primary = kept ? (
    <Button size="sm" asChild data-owner-open="">
      <a href={threadPath(slug, threadName)}>
        <ExternalLink data-icon="inline-start" />
        <span className="hidden sm:inline">{t('shareJam.openInWorkspace')}</span>
        <span className="sm:hidden">{t('shareJam.open')}</span>
      </a>
    </Button>
  ) : (
    // Not in an account yet: claim it. Once it is, the same dialog only moves it to a workspace.
    <Button size="sm" variant={claimed ? 'outline' : 'default'} onClick={() => setKeepOpen(true)} data-owner-keep={claimed ? 'move' : 'claim'}>
      <span className="hidden sm:inline">{t(claimed ? 'shareJam.move' : 'shareJam.keep')}</span>
      <span className="sm:hidden">{t(claimed ? 'shareJam.moveShort' : 'shareJam.keepShort')}</span>
    </Button>
  );
  // What the header keeps under More. Share (the guest link and who may use it) and the claim button stay in view.
  const headerActions = (
    <>
      {!kept && <PublishButton creds={jam.creds} state={publicState} onChange={changePublic} idToken={idToken} claimed={claimed} signedIn={signedIn} onClaim={() => void save()}
        artifacts={resourceSource} pinned={info?.pinnedArtifact ?? null} />}
      {user && (
        <Button variant="outline" size="sm" asChild data-owner-my-jams="">
          <a href="/jams">{t('jams.myJams')}</a>
        </Button>
      )}
    </>
  );

  return (
    <>
      <GuestThreadView
        viewer="owner"
        info={info}
        messages={jam.messages}
        hasOlder={jam.hasOlder}
        olderState={jam.olderState}
        onLoadOlder={jam.loadOlder}
        sendTick={jam.sendTick}
        send={send}
        nameRequest={askSignIn ? { reason: 'sign-in' } : null}
        cancelName={() => setAskSignIn(false)}
        retry={jam.retry}
        cancelQueued={jam.cancelQueued}
        headerActions={headerActions}
        headerPrimary={primary}
        onShare={() => openSettings(null)}
        requests={jam.requests}
        resourceSource={resourceSource}
        decisions={jam.decisions}
        onDecide={jam.decide}
        ownerPanel={ownerPanel}
        topBanner={topBanner}
        launcherCommand={data.launcherCommand}
        onConnectAgent={openConnect}
        onInvite={() => openSettings('access')}
        onUpdateWithAgent={kept ? undefined : () => setAgentUpdateOpen(true)}
        loadCredits={loadCredits}
        addFromAgent={kept ? null : addFromAgent}
        commentsClient={commentsClient}
        onResendVerification={idToken ? () => resendVerificationEmail(idToken) : undefined}
        onSignIn={signedIn ? undefined : () => goToCentralLogin(() => { void signIn(); })}
        account={user ? { name: user.displayName || user.email, email: user.email, photoURL: user.photoURL } : null}
        onSignOut={() => { void goToCentralLogout(signOut); }}
        onPinChange={changePin}
        onEditDetails={kept ? undefined : () => setDetailsOpen(true)}
        agentActions={{
          canAdd: OWNER_CAN_ADD_AGENTS,
          onAdd: () => setAddAgentOpen(true),
          // Not the agent the jam was shared for: turning the link off is how to stop that.
          canRemove: (agent) => agent.name !== data.agents[0]?.name,
          onRemove: jam.removeAgent,
        }}
      />
      <ConnectAgentDialog open={connectOpen} onOpenChange={setConnectOpen} viewer="owner" agentName={firstAgent?.name ?? null} mint={mintCode}
        note={hasCopy ? t('jamConnect.handBackNote', { agent: firstAgent ? agentDisplayName(firstAgent) : '' }) : undefined}
        onConnected={() => { void jam.refresh(); }} />
      {!kept && <OwnerAgentUpdateDialog open={agentUpdateOpen} onOpenChange={setAgentUpdateOpen} load={loadOwnerLink} />}
      {!kept && (
        <OwnerDetailsDialog open={detailsOpen} onOpenChange={setDetailsOpen} load={loadDetails} save={saveDetails}
          // The opening message is one of the jam's messages: read them again when it changed.
          onSaved={(_, changed) => { void (changed.intro ? jam.reload() : jam.refresh()); }} />
      )}
      <AddAgentDialog open={addAgentOpen} onOpenChange={setAddAgentOpen} viewer="owner" firstAgent={firstAgent?.name ?? null} onAdd={jam.addAgent} />
      <GuestPreviewDialog open={previewOpen} onOpenChange={setPreviewOpen} url={currentLink ? guestPreviewUrl(currentLink.url) : null} inviteOnly={currentLink?.access === 'invited'} />
      <GuestLinkDialog
        open={linkOpen}
        onOpenChange={setLinkOpen}
        channel={threadName}
        agentName={firstAgent ? agentDisplayName(firstAgent) : null}
        links={guestLinks.links}
        error={guestLinks.error}
        setLinks={guestLinks.setLinks}
        client={linksClient}
        focus={linkFocus}
        onPreview={currentLink ? openPreview : undefined}
        settingsRows={kept ? null : <>
          <AnswerModeRow creds={jam.creds} mode={answerMode ?? data.thread.responseMode ?? 'proactive'} agentName={firstAgent ? agentDisplayName(firstAgent) : null}
            onChange={(next) => { setAnswerMode(next); void jam.refresh(); }} />
          <ForkSettingRow creds={jam.creds} state={publicState} onChange={changePublic} />
        </>}
      />
      {!kept && (
        <KeepConversationDialog
          open={keepOpen}
          onOpenChange={setKeepOpen}
          network={slug}
          token={token}
          threadName={threadName}
          navigate={navigate}
          saved={claimed}
          onSaved={() => { setSavedHere(true); void jam.refresh(); }}
        />
      )}
    </>
  );
}
