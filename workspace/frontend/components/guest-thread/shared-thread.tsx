'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import { AddAgentDialog } from '@/components/guest-thread/add-agent-dialog';
import { ConnectAgentDialog } from '@/components/guest-thread/connect-agent-dialog';
import { SaveCard } from '@/components/share/owner-panel';
import { ForkButton, ReportLink, VisitorAskBox } from '@/components/share/jam-fork-publish';
import { JamSocialBar } from '@/components/share/jam-social';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useT } from '@/lib/i18n';
import { goToCentralLogin, goToCentralLogout } from '@/lib/auth-redirects';
import { appOriginHere } from '@/lib/jam-host';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { guestResourceSource, type ShareResources } from '@/lib/share-resources';
import { fetchJamCredits } from '@/lib/jam-api';
import { resendVerificationEmail } from '@/lib/account-api';
import { GuestLinkState } from '@/components/guest-thread/guest-link-state';
import { GuestThreadView } from '@/components/guest-thread/guest-thread-view';
import { ContinueInWorkspace } from '@/components/guest-thread/continue-in-workspace';
import { useGuestThread } from '@/components/guest-thread/use-guest-thread';

/**
 * Guest view of one shared thread. Opened from a link without an account:
 * no workspace provider, no auth token, only the public thread-link API.
 *
 * `appUrl`: this jam's page in the web app, given when the page may be shown on another host
 * (a published jam on the Jam host). Accounts live in the web app, so there signing in and
 * forking go to that page. `forkNow`: arrive with the Fork dialog open (`?fork=1`).
 */
export function SharedThread({ token, preview = false, appUrl, forkNow = false }: { token: string; preview?: boolean; appUrl?: string; forkNow?: boolean }) {
  const t = useT();
  const { user, idToken, loading, signIn, signOut } = useOpenAgentsAuth();
  const idTokenRef = useRef(idToken);
  idTokenRef.current = idToken;
  const getIdToken = useCallback(() => idTokenRef.current, []);
  // Invite-only jams: the signed-in account is the guest (its bearer goes on every call).
  const thread = useGuestThread(token, {
    preview,
    auth: { idToken: getIdToken, signedIn: !!user && !!idToken, ready: !loading, displayName: user?.displayName || user?.email || null },
  });
  const resourceSource = useMemo(() => {
    const source = guestResourceSource(token);
    // The page leads with an artifact: read the list of them along with the jam, not after it.
    // The first reader gets this answer; a failed one (a jam that wants a sign-in first) asks again.
    // Only for a visitor nobody is signed in as: a signed-in guest's calls wait for the jam to say
    // whether it wants the account sent along.
    let early: Promise<ShareResources> | null = idTokenRef.current ? null : source.fetchResources();
    early?.catch(() => { /* asked again below */ });
    return {
      ...source,
      fetchResources: () => {
        const first = early;
        early = null;
        return first ? first.catch(() => source.fetchResources()) : source.fetchResources();
      },
    };
  }, [token]);
  // A cloud copy's answers run on the asker's credits: what the signed-in person has left (null: signed out).
  const loadCredits = useCallback(async () => {
    const bearer = idTokenRef.current;
    return bearer ? fetchJamCredits(bearer) : null;
    // A new identity when the sign-in arrives or goes, so the line reads again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!idToken]);
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [savedNow, setSavedNow] = useState(false);

  if (thread.status !== 'ready' || !thread.info) {
    return (
      <GuestLinkState
        state={thread.status === 'ready' ? 'loading' : thread.status}
        onRetry={() => { void thread.reload(); }}
        email={thread.deniedEmail}
        preview={preview}
        onSignIn={() => goToCentralLogin(() => { void signIn(); })}
        onSwitchAccount={() => { void signOut().finally(() => goToCentralLogin(() => { void signIn(); })); }}
      />
    );
  }

  const info = thread.info;
  // Guests may bring their own agent when the owner allows it (and remove what they brought).
  const canBring = !preview && !thread.removed && info.canPost && !!info.allowGuestAgents;
  const openAddAgent = () => {
    if (thread.needsName()) thread.requestName(() => setConnectOpen(true));
    else setConnectOpen(true);
  };
  // A signed-in guest who only reads can keep the jam in My jams (posting does it too; an invited
  // person has it there already).
  const canSave = !preview && !!user && !thread.guest && !thread.removed && info.canPost && info.access !== 'invited' && !info.published;
  // A published jam is read-only for someone who isn't in it already: they fork it to ask the agent.
  const readOnly = !preview && !!info.published && !thread.guest;
  // On another host than the web app nobody is signed in, and the web app's page takes it from
  // there; unless that host learns the sign-in from the web app (the Jam host, lib/auth-bridge).
  const elsewhere = (() => {
    try { return !!appUrl && typeof window !== 'undefined' && new URL(appUrl).origin !== window.location.origin && !appOriginHere(); } catch { return false; }
  })();
  // What a visitor typed goes along in the fragment, which is never sent to a server.
  const toApp = (fork: boolean, ask?: string) => { window.location.assign(fork ? `${appUrl}?fork=1${ask ? `#ask=${encodeURIComponent(ask)}` : ''}` : appUrl!); };
  const signUp = () => { if (elsewhere) toApp(true); else goToCentralLogin(() => { void signIn(); }, { signUp: true }); };
  const agentName = info.agents[0]?.displayName || info.agents[0]?.name || '';
  // In a published jam Fork is the one thing a visitor can do, so it is the page's main button.
  const forkButton = <ForkButton token={token} idToken={idToken} variant={info.published ? 'default' : 'outline'} agent={agentName}
    label={info.published ? t('jamFork.forkAgent') : undefined} onSignUp={signUp} elsewhere={elsewhere ? () => toApp(true) : undefined} />;
  const saveCard = canSave || savedNow
    ? <SaveCard saved={savedNow} signedIn onSave={() => {
        void thread.join(user?.displayName || user?.email?.split('@')[0] || 'Guest').then(() => setSavedNow(true)).catch(() => { /* the button stays */ });
      }} />
    : undefined;
  return (
    <>
    <GuestThreadView
      info={thread.info}
      messages={thread.messages}
      hasOlder={thread.hasOlder}
      olderState={thread.olderState}
      onLoadOlder={thread.loadOlder}
      guest={thread.guest}
      nameRequest={thread.nameRequest}
      sendTick={thread.sendTick}
      send={thread.send}
      retry={thread.retry}
      cancelQueued={preview ? undefined : thread.cancelQueued}
      join={preview ? undefined : thread.join}
      cancelName={preview ? undefined : thread.cancelName}
      // A published jam's views, likes and forks, under More. On another host nobody is signed in: a like goes through the web app's page.
      headerActions={preview || !info.published ? undefined : (
        <JamSocialBar token={token} bearer={idToken} authReady={!loading}
          onSignIn={() => { if (elsewhere) toApp(false); else goToCentralLogin(() => { void signIn(); }); }} />
      )}
      headerPrimary={preview ? undefined : info.canFork ? forkButton : <ContinueInWorkspace token={token} />}
      composerReplacement={readOnly ? (info.canFork ? (
        <VisitorAskBox token={token} idToken={idToken} onSignUp={signUp} agent={agentName} authReady={!loading} startOpen={forkNow} free={!!info.freeFork}
          elsewhere={elsewhere ? (ask?: string) => toApp(true, ask) : undefined} />
      ) : (
        <Alert role="note" className="bg-muted/40" data-jam-read-only="">
          <AlertDescription>{t('jamFork.readOnlyNoFork')}</AlertDescription>
        </Alert>
      )) : undefined}
      ownerPanel={saveCard || info.published ? <div className="flex flex-col gap-2">{saveCard}{info.published && !preview && <ReportLink token={token} idToken={idToken} />}</div> : undefined}
      commentsClient={preview ? undefined : thread.commentsClient}
      addFromAgent={!preview && info.canAdd ? thread.addFromAgent : null}
      resourceSource={resourceSource}
      removed={!preview && thread.removed}
      preview={preview}
      loadCredits={preview ? null : loadCredits}
      onResendVerification={idToken ? () => resendVerificationEmail(idToken) : undefined}
      pinStorageKey={`oa-share-pin-closed:${token}`}
      onSignIn={(mode) => { if (elsewhere) toApp(false); else goToCentralLogin(() => { void signIn(); }, { signUp: mode === 'signup' }); }}
      account={!preview && user ? { name: user.displayName || user.email, email: user.email, photoURL: user.photoURL } : null}
      onSignOut={() => { void goToCentralLogout(signOut); }}
      agentActions={preview ? undefined : {
        canAdd: canBring,
        onAdd: openAddAgent,
        canRemove: (agent) => !!agent.mine,
        onRemove: thread.removeAgent,
      }}
    />
    {canBring && (
      <ConnectAgentDialog open={connectOpen} onOpenChange={setConnectOpen} viewer="guest" mint={thread.mintAgentCode}
        onConnected={() => { void thread.refreshInfo(); }}
        onRename={thread.renameAgent}
        onNeedName={() => { setConnectOpen(false); thread.requestName(() => setConnectOpen(true)); }}
        onManual={() => { setConnectOpen(false); setAddAgentOpen(true); }} />
    )}
    {canBring && (
      <AddAgentDialog open={addAgentOpen} onOpenChange={setAddAgentOpen} viewer="guest" firstAgent={info.agents[0]?.name ?? null}
        onAdd={thread.bringAgent} onNeedName={() => { setAddAgentOpen(false); thread.requestName(() => setAddAgentOpen(true)); }} />
    )}
    </>
  );
}
