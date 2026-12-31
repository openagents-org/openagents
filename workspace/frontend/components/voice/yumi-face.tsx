'use client';

/**
 * Yumi's face in voice mode, drawn as shapes so its parts can move. Everything is driven here, frame by frame: her
 * voice opens the mouth and sends sparks up, the pointer and the state of the turn move her head and eyes, a teal
 * ring shows while she listens. The engine is only read, never changed.
 */
import * as React from 'react';
import type { YumiVoiceEngine } from '@/lib/voice/yumi-voice-engine';

const SPARKS = 18;

export function YumiFace({ engine, className }: { engine: YumiVoiceEngine | null; className?: string }) {
  const root = React.useRef<SVGSVGElement>(null);
  const uid = React.useId().replace(/[^a-zA-Z0-9]/g, '');
  const id = (name: string) => `yf${uid}${name}`;

  React.useEffect(() => {
    const svg = root.current;
    if (!svg) return;
    const part = <T extends SVGElement>(name: string) => svg.querySelector<T>(`[data-part="${name}"]`)!;
    const eyeL = part('eyeL'), eyeR = part('eyeR'), bob = part('bob'), head = part('head'), feat = part('feat'), mouth = part('mouth'), glow = part('glow'), ear = part('ear');
    const sparkEls = Array.from(svg.querySelectorAll<SVGCircleElement>('[data-part="spark"]'));
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const face = { open: 0, wide: 0, blink: 0, nextBlink: 1500, gx: 0, gy: 0, px: 0, py: 0, pAt: -1e9, tilt: 0, eye: 1, hop: 0, was: false, glow: 0, mic: 0, orbit: 0, think: 0, at: 0 };
    const sparks = Array.from({ length: SPARKS }, () => ({ life: 1, ang: 0, r0: 0, sz: 0 }));
    const onPointer = (e: PointerEvent) => {
      const r = svg.getBoundingClientRect();
      face.px = Math.max(-1, Math.min(1, (e.clientX - r.left - r.width / 2) / 420));
      face.py = Math.max(-1, Math.min(1, (e.clientY - r.top - r.height / 2) / 420));
      face.pAt = performance.now();
    };
    window.addEventListener('pointermove', onPointer);
    const f = (v: number) => v.toFixed(2);
    const about = (x: number, y: number, t: string) => `translate(${x} ${y}) ${t} translate(${-x} ${-y})`;
    let frame = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const dt = Math.min(50, now - (face.at || now));
      face.at = now;
      const view = engine?.getView();
      const talking = !!engine?.yumiSpeaking(), thinking = !!view?.thinking && !talking, hearing = !!engine?.hearingNow(), asleep = !view?.live && !talking && !thinking;
      svg.style.filter = asleep ? 'saturate(.55) brightness(.92)' : '';
      let [loud, bright] = talking ? engine?.voiceLevel() ?? [0.35 + 0.3 * Math.sin(now / 70) * Math.sin(now / 190), 0.3] : [0, 0];
      if (still) { loud = talking ? 0.3 : 0; bright = 0.3; }
      const k = (cur: number, to: number, up: number, down?: number) => cur + (to - cur) * Math.min(1, dt / (to > cur ? up : (down || up)));
      face.open = k(face.open, loud, 55, 130); face.wide = k(face.wide, talking ? bright : 0.3, 90);
      if (talking && !face.was && !still) face.hop = 1;   // a little hop when she starts to speak
      face.was = talking; face.hop = Math.max(0, face.hop - dt / 420);
      // where she looks: at the pointer when it moved lately, up and aside while thinking, else a slow wander
      const follow = now - face.pAt < 4000 && !thinking && !asleep;
      const tx = thinking ? 0.8 : follow ? face.px : still ? 0 : Math.sin(now / 2600) * 0.35;
      const ty = thinking ? -0.9 : follow ? face.py : (still ? 0 : Math.sin(now / 3700) * 0.2) + (hearing ? -0.15 : 0);
      face.gx = k(face.gx, tx, 190); face.gy = k(face.gy, ty, 190);
      // eyes: blink, close when asleep, open a little wider while she listens
      face.nextBlink -= dt;
      if (face.nextBlink < 0) { face.blink = 150; face.nextBlink = 1800 + Math.random() * 4200; if (Math.random() < 0.2) face.nextBlink = 260; }
      face.blink = Math.max(0, face.blink - dt);
      face.eye = k(face.eye, asleep ? 0.12 : hearing ? 1.18 : 1, 120);
      const lid = Math.max(0.1, face.eye * (face.blink > 0 ? 0.1 : 1) * (1 - face.open * 0.1)), wide = hearing ? 1.1 : 1;
      eyeL.setAttribute('transform', about(106, 146, `scale(${wide} ${f(lid)})`));
      eyeR.setAttribute('transform', about(150, 146, `scale(${wide} ${f(lid)})`));
      // the peak: floats, leans to what it looks at, nods with the voice
      const breathe = still ? 0 : Math.sin(now / (asleep ? 2300 : 1700)), hopY = Math.sin(face.hop * Math.PI) * -8;
      face.tilt = k(face.tilt, (hearing ? -4 : 0) + face.gx * 3 + (talking ? (face.open - 0.3) * 2 : 0), 220);
      bob.setAttribute('transform', about(128, 128, `translate(0 ${f(breathe * 2 + hopY)}) scale(${f(1 + breathe * 0.006 + face.open * 0.015 + (hearing ? 0.025 : 0))})`));
      head.setAttribute('transform', about(128, 220, `rotate(${f(face.tilt)})`) + ` translate(${f(face.gx * 3)} ${f(face.gy * 2)})`);
      feat.setAttribute('transform', `translate(${f(face.gx * 6)} ${f(face.gy * 5)})`);
      // the mouth: a short line that opens into a pill, wider on bright sounds
      const op = face.open, hw = thinking ? 5 : asleep ? 8 : 12 + (face.wide - 0.45) * 5 * Math.min(1, op * 3), h = 6 + op * 22;
      mouth.setAttribute('x', f(128 - hw)); mouth.setAttribute('width', f(hw * 2)); mouth.setAttribute('height', f(h)); mouth.setAttribute('rx', f(Math.min(hw, h / 2)));
      // sparks: they lift off the peak while she speaks, and circle slowly while she thinks
      face.orbit += dt / 1100; face.think = k(face.think, thinking && !still ? 1 : 0, 250);
      sparks.forEach((q, j) => {
        const e = sparkEls[j];
        if (!e) return;
        q.life += dt / (900 + j * 40);
        if (q.life >= 1 && talking && !still && op > 0.3 && Math.random() < 0.22) { q.life = 0; q.ang = -Math.PI / 2 + (Math.random() - 0.5) * 2.6; q.r0 = 30 + Math.random() * 30; q.sz = 3 + Math.random() * 3.5; }
        if (q.life < 1) {
          const l = q.life, rr = q.r0 + l * 62;
          e.setAttribute('cx', f(128 + Math.cos(q.ang) * rr)); e.setAttribute('cy', f(140 + Math.sin(q.ang) * rr)); e.setAttribute('r', f(q.sz * (1 - l * 0.5))); e.setAttribute('opacity', f((1 - l) * 0.95));
        } else if (j < 5 && face.think > 0.02) {
          const a = face.orbit * 2.2 + j * 0.42;
          e.setAttribute('cx', f(128 + Math.cos(a) * 98)); e.setAttribute('cy', f(128 + Math.sin(a) * 98)); e.setAttribute('r', f(5 - j * 0.7)); e.setAttribute('opacity', f(face.think * (1 - j * 0.18)));
        } else e.setAttribute('opacity', '0');
      });
      // light around her: teal while she listens, blue-teal with her own voice
      face.mic = k(face.mic, hearing ? 1 : 0, 150, 400);
      face.glow = k(face.glow, talking ? 0.3 + op * 0.7 : face.mic * 0.6, 60, 260);
      glow.setAttribute('opacity', f(face.glow)); glow.setAttribute('r', f(136 + face.glow * 22)); glow.setAttribute('fill', `url(#yf${uid}${hearing ? 'hear' : 'talk'})`);
      ear.setAttribute('opacity', f(face.mic)); ear.setAttribute('r', f(129 + Math.sin(now / 240) * 1.5));
    };
    frame = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('pointermove', onPointer); };
  }, [engine, uid]);

  return (
    <svg ref={root} viewBox="0 0 256 256" aria-hidden className={className} style={{ overflow: 'visible', transition: 'filter .3s ease' }}>
      <defs>
        <clipPath id={id('clip')}><circle cx="128" cy="128" r="124" /></clipPath>
        <linearGradient id={id('ground')} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#2f6fe8" /><stop offset="1" stopColor="#10c9bb" /></linearGradient>
        <radialGradient id={id('talk')}><stop offset="0.62" stopColor="#5b8cff" stopOpacity=".9" /><stop offset="0.8" stopColor="#19d3c5" stopOpacity=".45" /><stop offset="1" stopColor="#19d3c5" stopOpacity="0" /></radialGradient>
        <radialGradient id={id('hear')}><stop offset="0.62" stopColor="#19d3c5" stopOpacity=".9" /><stop offset="0.82" stopColor="#19d3c5" stopOpacity=".4" /><stop offset="1" stopColor="#19d3c5" stopOpacity="0" /></radialGradient>
      </defs>
      <circle data-part="glow" cx="128" cy="128" r="138" fill={`url(#${id('talk')})`} opacity="0" />
      <g data-part="bob">
        <circle cx="128" cy="128" r="124" fill={`url(#${id('ground')})`} />
        <g clipPath={`url(#${id('clip')})`}>
          <g data-part="head">
            <path d="M 128 66 L 204 196 L 52 196 Z" fill="#fff" stroke="#fff" strokeWidth="44" strokeLinejoin="round" />
            <g data-part="feat">
              <circle data-part="eyeL" cx="106" cy="146" r="9" fill="#12305c" />
              <circle data-part="eyeR" cx="150" cy="146" r="9" fill="#12305c" />
              <rect data-part="mouth" x="116" y="169" width="24" height="6" rx="3" fill="#12305c" />
            </g>
          </g>
          <g>{Array.from({ length: SPARKS }, (_, j) => <circle key={j} data-part="spark" r="3" fill="#fff" opacity="0" />)}</g>
        </g>
        <circle data-part="ear" cx="128" cy="128" r="129" fill="none" stroke="#3ff0dc" strokeWidth="3" opacity="0" />
      </g>
    </svg>
  );
}
