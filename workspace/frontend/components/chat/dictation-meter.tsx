'use client';

import { useEffect, useRef, useState } from 'react';
import type { DictationPhase } from '@/lib/voice/use-dictation';

const A1 = '#7c5cff', A2 = '#3b9eff', A3 = '#22c7a9';
const BAR = 3, STEP = 5, HEIGHT = 24, WIDTH = 96;

/**
 * The voice level as a row of bars that scroll with what is being said, and
 * how long the recording has run. Shown in the message box's toolbar while
 * dictation listens; while the recording is written out the bars idle in a
 * slow wave. The same level drives the ring around the box through `--lvl` on
 * `ring`.
 */
export function DictationMeter({ phase, level, ring }: {
  phase: DictationPhase;
  level: () => number;
  /** The element that carries the ring: its `--lvl` follows the voice. */
  ring: React.RefObject<HTMLElement | null>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [seconds, setSeconds] = useState(0);
  const hearing = phase === 'hearing';
  const active = hearing || phase === 'working';

  useEffect(() => {
    if (!hearing) return;
    const from = Date.now();
    setSeconds(0);
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - from) / 1000)), 250);
    return () => clearInterval(timer);
  }, [hearing]);

  useEffect(() => {
    if (!active) return;
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const history: number[] = [];
    let smooth = 0, frame = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      // Quick to rise, slower to fall, so the bars and the ring follow speech without flicker.
      const v = hearing ? level() : 0;
      smooth += (v - smooth) * (v > smooth ? 0.5 : 0.12);
      history.push(smooth); if (history.length > 400) history.shift();
      ring.current?.style.setProperty('--lvl', smooth.toFixed(3));
      const c = canvas.current, g = c?.getContext('2d');
      if (!c || !g) return;
      const r = window.devicePixelRatio || 1;
      if (c.width !== WIDTH * r) { c.width = WIDTH * r; c.height = HEIGHT * r; }
      const W = c.width, H = c.height, n = Math.floor(WIDTH / STEP);
      g.clearRect(0, 0, W, H);
      const colours = g.createLinearGradient(0, 0, W, 0);
      colours.addColorStop(0, A3); colours.addColorStop(0.5, A2); colours.addColorStop(1, A1);
      g.fillStyle = colours;
      for (let i = 0; i < n; i++) {
        const value = hearing ? (history[history.length - 1 - (n - 1 - i) * 3] || 0)
          : still ? 0.15 : 0.12 + 0.1 * Math.sin(now / 130 - i * 0.5);
        const h = Math.max(2 * r, value * H * 0.95);
        g.globalAlpha = 0.35 + 0.65 * (i / n);
        g.beginPath(); g.roundRect(i * STEP * r, (H - h) / 2, BAR * r, h, 1.5 * r); g.fill();
      }
    };
    frame = requestAnimationFrame(draw);
    const el = ring.current;
    return () => { cancelAnimationFrame(frame); el?.style.removeProperty('--lvl'); };
  }, [active, hearing, level, ring]);

  if (!active) return null;
  return (
    <span className="flex items-center gap-2" data-dictation-meter aria-hidden>
      <canvas ref={canvas} style={{ width: WIDTH, height: HEIGHT }} />
      {hearing && <span className="text-xs tabular-nums text-muted-foreground">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>}
    </span>
  );
}
