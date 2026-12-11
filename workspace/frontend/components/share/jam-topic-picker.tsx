'use client';

import { useState } from 'react';
import { Check, Paperclip, Pencil } from 'lucide-react';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { Clamped } from './clamped';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '@/lib/i18n';

export interface JamTopic { title: string; summary: string; files?: string[] }

/** The longest summary the server takes (a topic is posted as its title plus the summary). */
export const TOPIC_SUMMARY_MAX = 7800;
const NO_AGENTS: string[] = [];

/** A topic's text as guests will read it, or the reason it can't be shared (it is empty). */
export function JamTopicSummary({ text }: { text: string }) {
  const t = useT();
  return text.trim() ? <MarkdownContent content={text} agentNames={NO_AGENTS} textOnlyImages /> : <p className="text-xs text-destructive">{t('jamSetup.topicEmpty')}</p>;
}

/** Rewriting a topic: the Markdown source, and the way back to what the agent wrote. */
export function JamTopicEditor({ index, topic, text, change }: { index: number; topic: JamTopic; text: string; change: (index: number, summary: string) => void }) {
  const t = useT();
  const edited = text.trim() !== topic.summary.trim();
  return (
    <div className="space-y-1.5">
      <Textarea value={text} maxLength={TOPIC_SUMMARY_MAX} rows={8} className="font-mono text-xs" onChange={(e) => change(index, e.target.value)}
        aria-label={t('jamSetup.topicSummaryLabel', { title: topic.title })} data-jam-topic-text={index} />
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{t('jamSetup.topicMarkdownHint')}</span>
        {edited && <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => change(index, topic.summary)} data-jam-topic-reset={index}>{t('jamSetup.topicReset')}</button>}
      </div>
    </div>
  );
}

/**
 * What the session covered, as the agent summarised it: one card per topic. The owner
 * keeps or leaves out each topic and can rewrite a summary before guests see it. There
 * are no raw messages to pick through.
 */
export function JamTopicPicker({ topics, text, kept, toggle, change, readOnly = false }: {
  topics: JamTopic[];
  /** Each topic's summary as it stands (the agent's, or the owner's edit). */
  text: string[];
  kept: boolean[];
  toggle: (index: number) => void;
  change: (index: number, summary: string) => void;
  readOnly?: boolean;
}) {
  const t = useT();
  const [editing, setEditing] = useState<number | null>(null);
  return (
    <ul className="divide-y" data-jam-topics="">
      {topics.map((topic, i) => {
        const on = kept[i] ?? false;
        const edited = text[i].trim() !== topic.summary.trim();
        return (
          <li key={i} className={`flex gap-3 px-4 py-4 sm:px-5 ${on ? '' : 'opacity-60'}`} data-jam-topic={i} data-jam-topic-kept={on ? 'yes' : 'no'}>
            <input type="checkbox" className="mt-1 size-4 shrink-0 accent-violet-700" checked={on} disabled={readOnly} onChange={() => toggle(i)}
              aria-label={t('jamSetup.topicKeep', { title: topic.title })} data-jam-topic-keep={i} />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <h3 className="min-w-0 flex-1 break-words text-sm font-semibold">{topic.title}</h3>
                {edited && <span className="text-xs text-muted-foreground" data-jam-topic-edited="">{t('jamSetup.topicEdited')}</span>}
                {!readOnly && (editing === i
                  ? <Button type="button" size="xs" variant="outline" onClick={() => setEditing(null)} data-jam-topic-done={i}><Check data-icon="inline-start" />{t('common.done')}</Button>
                  : <Button type="button" size="xs" variant="ghost" className="text-muted-foreground" onClick={() => setEditing(i)} data-jam-topic-edit={i}><Pencil data-icon="inline-start" />{t('jamSetup.topicEdit')}</Button>)}
              </div>
              {editing === i
                ? <JamTopicEditor index={i} topic={topic} text={text[i]} change={change} />
                : <div className="break-words text-sm leading-relaxed [&_.markdown-content>*:last-child]:mb-0" data-jam-topic-summary={i}>
                    {text[i].trim() ? <Clamped><JamTopicSummary text={text[i]} /></Clamped> : <JamTopicSummary text={text[i]} />}
                  </div>}
              {!!topic.files?.length && (
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" data-jam-topic-files={i}>
                  <Paperclip size={12} className="shrink-0" />{topic.files.map((name) => <span key={name} className="break-all rounded bg-muted px-1.5 py-0.5">{name}</span>)}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
