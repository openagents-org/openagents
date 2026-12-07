'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useT } from '@/lib/i18n';

/**
 * Long content at a readable height: the first lines, a fade, and "Show more" to open it in
 * place. Content that fits shows in full, with no button.
 */
export function Clamped({ children, lines = 7, className }: { children: ReactNode; lines?: number; className?: string }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const limit = lines * 1.625;   // rem, at the body's line height
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setLong(el.scrollHeight > limit * 16 + 24);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [limit]);
  return (
    <div className={className} data-clamped={long ? (open ? 'open' : 'closed') : 'fits'}>
      <div ref={box} className="relative overflow-hidden" style={long && !open ? { maxHeight: `${limit}rem` } : undefined}>
        <div>{children}</div>
        {long && !open && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-card to-transparent" aria-hidden="true" />}
      </div>
      {long && (
        <button type="button" className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          aria-expanded={open} onClick={() => setOpen((v) => !v)} data-clamped-toggle="">
          {open ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
          {t(open ? 'common.showLess' : 'common.showMore')}
        </button>
      )}
    </div>
  );
}
