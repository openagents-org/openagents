'use client';

import { useState } from 'react';
import { ArrowLeft, ChevronRight, RotateCcw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { useFormatters, useT } from '@/lib/i18n';
import { dueCards, reviewCard, type Deck } from './study-logic';
import { DeleteButton, GeneratePanel, JobList, NumberPicker } from './study-ui';
import { useStudy } from './use-study';

export function StudyCards() {
  const t = useT();
  const { list, request, remove } = useStudy();
  const [openId, setOpenId] = useState<string | null>(null);
  const [count, setCount] = useState(10);
  const decks = list('deck');
  const open = decks.find(({ id }) => id === openId);
  if (open) return <Review key={open.id} id={open.id} deck={open.doc} onBack={() => setOpenId(null)} />;

  return (
    <>
      <GeneratePanel action={t('apps.makeCards')}
        options={<NumberPicker value={count} onChange={setCount} options={[5, 10, 20, 30]} label={(n) => t('apps.cardCount', { count: n })} />}
        onGenerate={(materials, agent) => request({ kind: 'deck', count, agent, materials, title: t('apps.cardsFrom', { name: materials[0].name }) })} />
      <JobList filter={(job) => job.kind === 'deck'} />
      {decks.map(({ id, doc }) => {
        const due = dueCards(doc).length;
        return (
          <div key={id} className="flex items-center gap-1 rounded-xl border p-2 pl-4">
            <button type="button" className="flex min-w-0 flex-1 items-center gap-3 py-2 text-left" onClick={() => setOpenId(id)}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{doc.title}</p>
                <p className="text-sm text-muted-foreground">{t('apps.cardCount', { count: doc.cards.length })}</p>
              </div>
              {due > 0 && <Badge>{t('apps.dueCount', { count: due })}</Badge>}
              <ChevronRight className="size-4 text-muted-foreground" />
            </button>
            <DeleteButton name={doc.title} onDelete={() => { remove('deck', id).catch(() => {}); }} />
          </div>
        );
      })}
    </>
  );
}

function Review({ id, deck, onBack }: { id: string; deck: Deck; onBack: () => void }) {
  const t = useT();
  const { formatDateTime } = useFormatters();
  const { update } = useStudy();
  // One sitting: the cards to go through, fixed when it starts so nothing moves under the student.
  const [queue, setQueue] = useState(() => dueCards(deck).map((c) => c.id));
  const [done, setDone] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const card = deck.cards.find((c) => c.id === queue[0]);

  const start = (ids: string[]) => { setQueue(ids); setDone(0); setFlipped(false); };
  const mark = (gotIt: boolean) => {
    update('deck', id, (now) => ({ ...(now ?? deck), cards: (now ?? deck).cards.map((c) => (c.id === card!.id ? reviewCard(c, gotIt) : c)) })).catch(() => {});
    setQueue((rest) => rest.slice(1));
    setDone((n) => n + 1);
    setFlipped(false);
  };

  return (
    <>
      <div className="flex items-center gap-2">
        <Button size="icon-sm" variant="ghost" aria-label={t('common.back')} onClick={onBack}><ArrowLeft /></Button>
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold">{deck.title}</h1>
        {card && <span className="text-sm tabular-nums text-muted-foreground">{done + 1} / {done + queue.length}</span>}
      </div>
      {card ? (
        <>
          <button type="button" aria-live="polite" onClick={() => setFlipped(!flipped)}
            className="flex min-h-64 flex-col items-center justify-center gap-4 rounded-xl border bg-card p-6 text-center hover:bg-muted/50">
            <span className="text-xs text-muted-foreground">{t(flipped ? 'apps.answer' : 'apps.question')}</span>
            <span className="text-lg break-words whitespace-pre-wrap">{flipped ? card.back : card.front}</span>
            {!flipped && <span className="text-xs text-muted-foreground">{t('apps.flipHint')}</span>}
          </button>
          <div className="grid grid-cols-2 gap-3">
            <Button size="lg" variant="outline" disabled={!flipped} onClick={() => mark(false)}>{t('apps.again')}</Button>
            <Button size="lg" disabled={!flipped} onClick={() => mark(true)}>{t('apps.gotIt')}</Button>
          </div>
        </>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>{t('apps.allCaughtUp')}</EmptyTitle>
            <EmptyDescription>{t('apps.nextReview', { time: formatDateTime(Math.min(...deck.cards.map((c) => c.due))) })}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {dueCards(deck).length > 0 && <Button onClick={() => start(dueCards(deck).map((c) => c.id))}>{t('apps.reviewDue')}</Button>}
            <Button variant="outline" onClick={() => start(deck.cards.map((c) => c.id))}><RotateCcw />{t('apps.reviewAll')}</Button>
          </EmptyContent>
        </Empty>
      )}
    </>
  );
}
