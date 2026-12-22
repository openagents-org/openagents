'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SettingsCard } from '@/components/settings/settings-card';
import { getAccountPublicProfile, saveAccountPublicProfile, type AccountPublicProfile } from '@/lib/account-api';
import { profileUrl } from '@/lib/profile-url';

function slug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28).replace(/-$/, '');
}

function formatDate(iso: string) {
  try { return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }); } catch { return iso; }
}

/**
 * Every account has a profile page on the OpenAgents site, shown unless the
 * owner hides it: /u/~<random id>, or /u/<handle> once a handle is claimed.
 */
export function PublicProfileCard({ idToken, displayName }: { idToken: string; displayName: string }) {
  const [profile, setProfile] = useState<AccountPublicProfile | null>(null);
  const [handle, setHandle] = useState('');
  const [bio, setBio] = useState('');
  const [editingHandle, setEditingHandle] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const apply = (next: AccountPublicProfile) => {
    setProfile(next);
    setBio(next.bio);
    setEditingHandle(false);
  };

  useEffect(() => {
    const controller = new AbortController();
    setProfile(null);
    setError('');
    setStatus('');
    getAccountPublicProfile(idToken, controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      // The server suggests only free handles; older servers send no suggestion field.
      const suggestion = next.suggestedHandle === undefined ? slug(displayName) : next.suggestedHandle ?? '';
      setHandle(next.handle ?? suggestion);
      apply(next);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Profile settings are currently unavailable.');
    });
    return () => controller.abort();
  }, [idToken, displayName]);

  const save = async (update: { handle?: string; bio?: string; hidden?: boolean }, done: string) => {
    setSaving(true);
    setError('');
    setStatus('');
    try {
      const saved = await saveAccountPublicProfile(idToken, update);
      setHandle(saved.handle ?? handle);
      apply(saved);
      setStatus(done);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save your profile.');
    } finally {
      setSaving(false);
    }
  };

  const claimed = profile?.handle ?? '';
  const hidden = profile?.hidden ?? !profile?.isPublic;
  const changeDeadline = profile?.canChangeHandle ? profile.handleChangeDeadline ?? null : null;
  const normalized = handle.trim().toLowerCase();
  const valid = normalized.length >= 3 && normalized.length <= 28 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized);
  const changing = Boolean(claimed) && editingHandle && normalized !== claimed;
  const url = profile ? profileUrl(profile) : '';

  const hint = !claimed
    ? 'Claim a handle to give your page a short address. Use 3–28 letters, numbers or hyphens; you can change it once in the first 30 days.'
    : changeDeadline
      ? `You can change your handle once, until ${formatDate(changeDeadline)}. Your old handle stays reserved for you for 90 days.`
      : 'Your handle is permanent.';

  return (
    <SettingsCard title="Public profile" description="Your profile page on OpenAgents shows your display name, uploaded photo, handle and bio. Teammates still see your display name in workspaces.">
      {profile ? (
        <div className="flex max-w-md flex-col gap-3">
          {url && (
            <p className="text-sm">
              {hidden ? 'Your profile page (hidden): ' : 'Your profile page: '}
              <a href={url} target="_blank" rel="noopener noreferrer" className="break-all underline">{url}</a>
            </p>
          )}
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={hidden} disabled={saving}
              onChange={(event) => void save({ hidden: event.target.checked }, event.target.checked ? 'Your profile page is hidden.' : 'Your profile page is visible.')} />
            Hide my profile page from other people
          </label>
          <form className="flex flex-col gap-3" onSubmit={(event) => {
            event.preventDefault();
            if (!valid || saving) return;
            if (changing && !window.confirm(`Change your handle from @${claimed} to @${normalized}? You can only do this once.`)) return;
            void save({ handle: changing || !claimed ? normalized : claimed, bio: claimed ? bio : undefined },
              changing ? 'Handle changed.' : claimed ? 'Profile saved.' : 'Handle claimed.');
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
            {claimed && <>
              <label htmlFor="public-profile-bio" className="text-sm font-medium">Bio</label>
              <textarea id="public-profile-bio" rows={3} maxLength={160} className="rounded-md border bg-background p-2 text-sm"
                disabled={saving} value={bio} onChange={(event) => setBio(event.target.value)} />
            </>}
            <Button type="submit" size="sm" className="self-start" disabled={!valid || saving}>
              {saving ? 'Saving…' : !claimed ? 'Claim handle' : changing ? 'Change handle' : 'Save profile'}
            </Button>
          </form>
          <p className="text-sm text-muted-foreground" role="status">{status}</p>
        </div>
      ) : !error && <p className="text-sm text-muted-foreground" role="status">Loading profile settings…</p>}
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </SettingsCard>
  );
}
