'use client';

import { useEffect, useRef, useState } from 'react';
import { Heart } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { compactCount, countJamView, fetchJamSocial, markViewed, setJamLike, viewedToday, withLike, type JamSocial } from '@/lib/jam-social';

const storage = () => { try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; } };

/**
 * A published jam's views, likes and forks, in its header. Opening the page reports a view
 * (once a day per browser; the server never counts the owner). A like needs a sign-in:
 * `onSignIn` starts one for a visitor who clicks the heart without it.
 *
 * `authReady`: the sign-in state is known, so the first call can carry it (an owner's own
 * visit must not be reported before the page knows it is the owner).
 */
export function JamSocialBar({ token, bearer, authReady, count = true, onSignIn, className }: {
  token: string; bearer: string | null; authReady: boolean; count?: boolean; onSignIn?: () => void; className?: string;
}) {
  const t = useT();
  const [state, setState] = useState<JamSocial | null>(null);
  const [busy, setBusy] = useState(false);
  const bearerRef = useRef(bearer);
  bearerRef.current = bearer;

  useEffect(() => {
    if (!authReady) return;
    let stale = false;
    const store = storage();
    const report = count && !viewedToday(token, store);
    (report ? countJamView(token, bearer) : fetchJamSocial(token, bearer))
      .then((next) => { if (!stale) { setState(next); if (report) markViewed(token, store); } })
      .catch(() => { /* a page without its numbers is still the page */ });
    return () => { stale = true; };
    // A new sign-in reads again, so the heart shows this person's like.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, authReady, !!bearer, count]);

  if (!state) return null;
  const toggle = () => {
    const now = bearerRef.current;
    if (!now) { onSignIn?.(); return; }
    if (busy) return;
    const before = state;
    const on = !state.liked;
    setState(withLike(state, on));
    setBusy(true);
    setJamLike(token, now, on).then(setState).catch(() => setState(before)).finally(() => setBusy(false));
  };
  const likeLabel = state.liked ? t('jamFork.socialUnlike') : bearer ? t('jamFork.socialLike') : t('jamFork.socialLikeSignIn');
  const stat = 'inline-flex h-8 items-center text-[13px] whitespace-nowrap tabular-nums text-muted-foreground';
  return (
    <div className={cn('flex shrink-0 items-center', className)} data-jam-social="">
      <WithTooltip label={t('jamFork.socialViews', { count: state.views })}>
        <span className={stat} aria-label={t('jamFork.socialViews', { count: state.views })} data-jam-views={state.views}>
          {t('jamFork.socialViews', { count: state.views }).replace(String(state.views), compactCount(state.views))}
        </span>
      </WithTooltip>
      <WithTooltip label={t('jamFork.socialForks', { count: state.forks })}>
        <span className={cn(stat, 'max-sm:hidden')} aria-label={t('jamFork.socialForks', { count: state.forks })} data-jam-forks={state.forks}>
          <span aria-hidden="true" className="px-1">·</span>{t('jamFork.socialForks', { count: state.forks }).replace(String(state.forks), compactCount(state.forks))}
        </span>
      </WithTooltip>
      <WithTooltip label={likeLabel}>
        <Button variant="outline" size="sm" className={cn('ml-3 gap-1 tabular-nums', state.liked ? 'text-rose-600 hover:text-rose-600 dark:text-rose-400' : 'text-muted-foreground')}
          aria-pressed={state.liked} aria-label={`${likeLabel} (${t('jamFork.socialLikes', { count: state.likes })})`} onClick={toggle} data-jam-like={state.liked ? 'on' : 'off'}>
          <Heart aria-hidden="true" className={cn('size-4', state.liked && 'fill-current')} />{compactCount(state.likes)}
        </Button>
      </WithTooltip>
    </div>
  );
}
