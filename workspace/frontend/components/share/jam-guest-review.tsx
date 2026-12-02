'use client';

import { useEffect, useRef } from 'react';
import { ArrowLeft, Eye, MessageSquare, Paperclip } from 'lucide-react';
import { HumanAvatarFace } from '@/components/chat/human-avatar-face';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { AgentIcon } from '@/components/icons/agent-icons';
import { JamFilePreview, JamFileThumbnail } from './jam-file-preview';
import { Button } from '@/components/ui/button';
import type { Draft, JamSelection } from './jam-setup';
import { useT } from '@/lib/i18n';

export function JamGuestReview({ draft, selection, back }: { draft: Draft; selection: JamSelection; back: () => void }) {
  const t = useT();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); heading.current?.closest('main')?.scrollTo({ top: 0 }); }, []);
  const { excerpts, files, title, intro, guests_can_post } = selection;
  const gallery = files.map(i => draft.files[i]);
  return <section className="mx-auto max-w-3xl space-y-4 pb-8">
    <div className="flex items-center justify-between">
      <Button type="button" variant="outline" size="sm" onClick={back}><ArrowLeft />{t('jamSetup.backToSelection')}</Button>
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><Eye size={14} /> {t('jamSetup.guestPreview')}</span>
    </div>
    <div className="overflow-hidden rounded-2xl border bg-card shadow-sm">
      <header className="space-y-3 bg-slate-800 bg-cover bg-center p-6 text-white sm:p-8"
        style={{ backgroundImage: 'linear-gradient(100deg,rgba(16,29,37,.75),rgba(16,29,37,.38)),url(/images/onboarding/water-lilies.webp)' }}>
        <h1 ref={heading} tabIndex={-1} className="break-words text-3xl font-semibold tracking-tight outline-none">{title || t('jamSetup.untitled')}</h1>
        <p className="text-sm">{t('jamSetup.reviewMessages', { count: excerpts.length })} · {t('jamSetup.reviewArtifacts', { count: files.length })} · {guests_can_post ? t('jamSetup.guestsCanPost') : t('jamSetup.viewOnly')}</p>
      </header>
      <div className="divide-y px-5 sm:px-8">
        {files.length > 0 && <section aria-label={t('jamSetup.artifactsSection')} className="space-y-2 py-4"><h2 className="text-xs font-medium text-muted-foreground">{t('jamSetup.artifactsHeading')}</h2>
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,9rem),1fr))] gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))] sm:gap-3">
            {files.map(i => <li key={i} className="min-w-0 overflow-hidden rounded-xl border bg-card">
              <JamFilePreview file={draft.files[i]} gallery={gallery}>
                <span className="flex aspect-[1.6] w-full items-center justify-center overflow-hidden bg-muted/60"><JamFileThumbnail file={draft.files[i]} /></span>
                <span className="flex items-center gap-1.5 border-t px-2.5 py-2 text-xs font-medium"><Paperclip size={12} className="shrink-0 text-muted-foreground" /><span className="truncate" title={draft.files[i]}>{draft.files[i]}</span></span>
              </JamFilePreview></li>)}
          </ul></section>}
        {excerpts.map(i => {
          const message = draft.excerpts[i];
          return <article key={i} className="flex items-start gap-3 py-4">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted">{message.author === 'agent' ? <AgentIcon name={draft.agent_type || 'default'} size={18} /> : <HumanAvatarFace seed={draft.owner_name || 'You'} className="size-8" />}</span>
            <div className="min-w-0 text-sm"><strong>{message.author === 'agent' ? draft.agent_name : draft.owner_name || t('jamSetup.you')}</strong>
              <div className="mt-1 break-words"><MarkdownContent content={message.text} agentNames={[draft.agent_name]} textOnlyImages /></div></div></article>;
        })}
        {intro && <article className="flex items-start gap-3 py-4">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted"><AgentIcon name={draft.agent_type || 'default'} size={18} /></span>
          <div className="min-w-0 text-sm"><strong>{draft.agent_name}</strong><div className="mt-1 break-words"><MarkdownContent content={intro} agentNames={[draft.agent_name]} textOnlyImages /></div></div></article>}
        {!excerpts.length && !intro && <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><MessageSquare size={16} />{t('jamSetup.emptyConversation')}</p>}
      </div>
    </div>
  </section>;
}
