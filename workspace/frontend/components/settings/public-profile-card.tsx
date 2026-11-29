'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SettingsCard } from '@/components/settings/settings-card';
import { getAccountPublicProfile, saveAccountPublicProfile, type AccountPublicProfile } from '@/lib/account-api';
import { markHandleNudgeSeen } from '@/lib/handle-nudge';

function slug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28).replace(/-$/, '');
}

function formatDate(iso: string) {
  try { return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }); } catch { return iso; }
}

export function PublicProfileCard({ idToken, displayName }: { idToken: string; displayName: string }) {
  const [handle, setHandle] = useState('');
  const [bio, setBio] = useState('');
  const [published, setPublished] = useState(false);
  const [savedPublic, setSavedPublic] = useState(false);
  const [claimed, setClaimed] = useState('');
  const [changeDeadline, setChangeDeadline] = useState<string | null>(null);
  const [editingHandle, setEditingHandle] = useState(false);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => { markHandleNudgeSeen(); }, []);

  const apply = (profile: AccountPublicProfile) => {
    setClaimed(profile.handle ?? '');
    setBio(profile.bio);
    setPublished(profile.isPublic);
    setSavedPublic(profile.isPublic);
    setChangeDeadline(profile.canChangeHandle ? profile.handleChangeDeadline ?? null : null);
    setEditingHandle(false);
  };

  useEffect(() => {
    const controller = new AbortController();
    setReady(false);
    setError('');
    setStatus('');
    getAccountPublicProfile(idToken, controller.signal).then((profile) => {
      if (controller.signal.aborted) return;
      // The server suggests only free handles; older servers send no suggestion field.
      const suggestion = profile.suggestedHandle === undefined ? slug(displayName) : profile.suggestedHandle ?? '';
      setHandle(profile.handle ?? suggestion);
      apply(profile);
      setReady(true);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Profile settings are currently unavailable.');
    });
    return () => controller.abort();
  }, [idToken, displayName]);

  const normalized = handle.trim().toLowerCase();
  const valid = normalized.length >= 3 && normalized.length <= 28 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized);
  const changing = Boolean(claimed) && editingHandle && normalized !== claimed;
  const base = process.env.NEXT_PUBLIC_PROFILE_BASE_URL ||
    (typeof window !== 'undefined' && window.location.hostname === 'workspace.openagents.org' ? 'https://openagents.org' : '');
  const url = base && claimed ? `${base.replace(/\/+$/, '')}/u/${encodeURIComponent(claimed)}` : '';

  const hint = !claimed
    ? 'Use 3–28 letters, numbers or hyphens. You can change it once in the first 30 days; after that it is permanent.'
    : changeDeadline
      ? `You can change your handle once, until ${formatDate(changeDeadline)}. Your old handle stays reserved for you for 90 days.`
      : 'Your handle is permanent.';

  return (
    <SettingsCard title="Public profile" description="Claim a handle across this OpenAgents platform. You can keep your profile private.">
      {ready ? (
        <form className="flex max-w-md flex-col gap-3" onSubmit={async (event) => {
          event.preventDefault();
          if (!valid || saving) return;
          if (changing && !window.confirm(`Change your handle from @${claimed} to @${normalized}? You can only do this once.`)) return;
          setSaving(true);
          setError('');
          setStatus('');
          try {
            const saved = await saveAccountPublicProfile(idToken, { handle: changing || !claimed ? normalized : claimed, bio, isPublic: published });
            setHandle(saved.handle ?? '');
            apply(saved);
            setStatus(changing ? 'Handle changed.' : 'Profile saved.');
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Could not save your profile.');
          } finally {
            setSaving(false);
          }
        }}>
          <label htmlFor="public-profile-handle" className="text-sm font-medium">Handle</label>
          <div className="flex items-center gap-2">
            <Input id="public-profile-handle" required minLength={3} maxLength={28} readOnly={Boolean(claimed) && !editingHandle} disabled={saving} value={handle}
              autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(event) => setHandle(event.target.value)} aria-describedby="public-profile-hint" />
            {claimed && changeDeadline && (
              <Button type="button" variant="outline" size="sm" className="shrink-0" disabled={saving} onClick={() => {
                if (editingHandle) setHandle(claimed);
                setEditingHandle(!editingHandle);
              }}>{editingHandle ? 'Cancel' : 'Change'}</Button>
            )}
          </div>
          <p id="public-profile-hint" className="text-xs text-muted-foreground">{hint}</p>
          <label htmlFor="public-profile-bio" className="text-sm font-medium">Bio</label>
          <textarea id="public-profile-bio" rows={3} maxLength={160} className="rounded-md border bg-background p-2 text-sm"
            disabled={saving} value={bio} onChange={(event) => setBio(event.target.value)} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={published} disabled={saving} onChange={(event) => setPublished(event.target.checked)} />
            Show my name, uploaded photo, handle and bio publicly
          </label>
          {url && savedPublic && (
            <a href={url} target="_blank" rel="noopener noreferrer" className="break-all text-sm underline" aria-label="Open your public profile">{url}</a>
          )}
          <Button type="submit" size="sm" className="self-start" disabled={!valid || saving}>
            {saving ? 'Saving…' : !claimed ? 'Claim handle' : changing ? 'Change handle' : 'Save profile'}
          </Button>
          <p className="text-sm text-muted-foreground" role="status">{status}</p>
        </form>
      ) : !error && <p className="text-sm text-muted-foreground" role="status">Loading profile settings…</p>}
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </SettingsCard>
  );
}
