/**
 * Talking with Yumi by voice: the engine behind the card.
 *
 * The microphone stays open; there is no button per sentence. The engine notices when speech starts and when it has
 * stopped for a moment, sends that stretch to the server as one turn (`/v1/voice/chat/live`), shows Yumi's streamed
 * reply and speaks it sentence by sentence (`/speak`) while it is still arriving. Her reply may carry actions: open a
 * thread, post a message, start a thread, stop an agent. A message waits on the card for ten seconds, visible and
 * cancellable, before it goes; a new thread is only proposed and waits for the person's yes.
 *
 * The person may speak over her. Her own voice leaks back into the microphone, so speech over her first only turns
 * her down, and stops her once it is clearly the person (see `onFrame` and the helpers in yumi-turns.ts).
 *
 * The engine holds no React state. It keeps one plain `view` object for the card, replaced on every change, and tells
 * its listeners.
 */
import { BACKCHANNEL, BARE_STOP, hasWord, heardOwnWords, isChinese, looksDone, nextPiece, notHers, soundsLikeHers, stripOwn, wav16k } from './yumi-turns';

export const HOLD_SECONDS = 10;          // a message waits this long, visible and cancellable, before it goes
export const NEW_THREAD_SECONDS = 3;     // after the person's yes, a new thread waits this long before it is created
const PROPOSAL_SECONDS = 45;             // a proposed new thread nobody answered is dropped, so a late "yes" cannot create it
const STATE_EVERY_MS = 5000;             // how often the threads are read again
const LINES_KEPT = 40;

// Turn-taking. All in milliseconds of sound.
const SPEC_MS = 120, DONE_MS = 380, UNSURE_MS = 1300, MIN_SPEECH_MS = 280, SHORT_MS = 130, PRE_ROLL_MS = 600, MAX_UTTER_MS = 30000, AFTER_YUMI_MS = 300;
const BARGE_START_MS = 220, BARGE_PEEK_MS = 450, BARGE_SURE_MS = 1000;
const JOIN_MS = 2500, JOIN_SPOKEN_MS = 3500;
const MIC_FRAME = 2048;                  // samples per microphone frame (about 43 ms at 48 kHz); the timings above were tuned with it

export type YumiLang = 'en' | 'zh';

export interface YumiVoiceAccess { api: string; network: string; headers: Record<string, string> }

/** Something the card says in the interface language, not in Yumi's words. */
export type YumiNote =
  | { code: 'nothingHeard' | 'ownVoice' | 'stayedQuiet' | 'notSetUp' }
  | { code: 'stoppedByWord' | 'error' | 'notSent' | 'notStopped' | 'voiceFallback' | 'unreachable'; detail: string };

export type YumiNotice =
  | { code: 'sent' | 'started'; title: string }
  | { code: 'notSent'; detail: string }
  | { code: 'proposalExpired' };

export type YumiLine = { id: number } & ({ kind: 'you' | 'yumi'; text: string } | { kind: 'note'; note: YumiNote });

export interface YumiPendingView {
  kind: 'post' | 'start';
  /** post: the thread it goes to. */
  title: string;
  /** start: the agents the new thread is for. */
  agents: string[];
  text: string;
  /** start: the person has said yes and the short wait is running. */
  approved: boolean;
  /** Seconds left of the wait, null while a proposal waits for a yes. */
  left: number | null;
  total: number;
}

export interface YumiVoiceView {
  /** loading until the server has answered; off when voice chat is not set up there. */
  ready: 'loading' | 'ready' | 'off' | 'unreachable';
  /** The microphone is open. */
  live: boolean;
  /** The person switched the microphone off again after having it on. */
  muted: boolean;
  micBlocked: boolean;
  hearing: boolean;
  thinking: boolean;
  lines: YumiLine[];
  pending: YumiPendingView | null;
  voices: string[];
  voice: string;
  speakAloud: boolean;
  interrupt: boolean;
}

interface Thread { n: number; id: string; title: string; agents: string[]; status: string; last: string; at?: number; log: unknown[] }
interface Action { action: string; target?: string; which?: string; text?: string; title?: string; agents?: string[]; ok?: boolean }
interface Pending { kind: 'post' | 'start'; target?: string; text: string; agents: string[]; title: string; approved: boolean; left: number | null; total: number; age: number; tick?: ReturnType<typeof setInterval> }
interface Barge { hard: boolean; peak: number; withOut: number; through?: boolean; peeked?: boolean; peeks?: number; peekAt?: number; echoish?: boolean; soft?: boolean }
interface Utterance { voiced: boolean; stoppedAt: number; wait?: number; frames?: Float32Array[]; rate?: number; text?: string; fullText?: string; before?: string; barge?: Barge }
interface Flight { held: boolean; dead: boolean; acted: boolean; did: boolean; buf: LiveEvent[]; said: string; voiced: boolean; stoppedAt: number; ctl: AbortController; raw?: string; resume: () => void; drop: () => void }
interface LiveEvent { said?: string; delta?: string; error?: string; actions?: Action[]; raw?: string; ms?: Record<string, number> }
interface Word { at: number; text: string; end: number }
/** How long one spoken turn took, from the moment the person stopped: kept for measuring, shown nowhere. */
export interface YumiTiming { said: string; wait?: number; words?: number; sound?: number; t0: number }

const stored = (key: string): string | null => { try { return window.localStorage.getItem(key); } catch { return null; } };
const store = (key: string, value: string) => { try { window.localStorage.setItem(key, value); } catch { /* private mode */ } };
const now = () => performance.now();
const stopped = () => Object.assign(new Error('stopped'), { name: 'AbortError' });

const LINE = {
  greeting: { en: "Hi, I'm Yumi. Ask me how things are going, what needs you, or tell me what an agent should do.", zh: '你好，我是 Yumi。可以问我进展如何、有什么需要你处理，或者告诉我让哪个智能体做什么。' },
  language: { en: 'All right, we speak English.', zh: '好的，我们说中文。' },
  voice: { en: 'Hi, this is how I sound now.', zh: '你好，我是 Yumi。' },
};

export class YumiVoiceEngine {
  view: YumiVoiceView = { ready: 'loading', live: false, muted: false, micBlocked: false, hearing: false, thinking: false, lines: [], pending: null, voices: [], voice: '', speakAloud: true, interrupt: stored('yumi-voice-interrupt') !== 'off' };
  /** Timings of the spoken turns so far, and what happened around interruptions: for measuring. */
  readonly timings: YumiTiming[] = [];
  readonly events: Array<Record<string, unknown>> = [];

  private listeners = new Set<() => void>();
  private disposed = false;
  private lang: YumiLang;
  private lineId = 0;

  // the workspace as Yumi sees it
  private threads: Thread[] = [];
  private agents: string[] = [];
  private focus: string | null = null;
  private shown: string | null = null;        // what the workspace was last asked to show
  private pending: Pending | null = null;
  private stateSeen = '';
  private stateTimer: ReturnType<typeof setInterval> | null = null;
  private history: Array<{ role: string; content: string }> = [];

  // her voice
  private ttsRate = 48000;
  private outCtx: AudioContext | null = null;
  private outGain: GainNode | null = null;
  private outAna: AnalyserNode | null = null;
  private outBuf = new Float32Array(1024);
  private outHeld = 0;
  private outHeldAt = 0;
  private playhead = 0;
  private speakGen = 0;
  private lastSpeak: Promise<void> = Promise.resolve();
  private lastStarted: Promise<void> = Promise.resolve();
  private sources: AudioBufferSourceNode[] = [];
  private pendingSpeech = 0;
  private yumiWords: Word[] = [];
  private heardPieces: string[] = [];
  private cutNote = '';
  private troubleAt = 0;
  private mark: YumiTiming | null = null;

  // the turn in progress
  private busy = false;
  private queue: Utterance[] = [];
  private flight: Flight | null = null;
  private joining: Flight | null = null;

  // the microphone
  private stream: MediaStream | null = null;
  private micCtx: AudioContext | null = null;
  private micNode: ScriptProcessorNode | null = null;
  private micRate = 48000;
  private noise = 0.004;
  private speaking = false;
  private deafUntil = 0;
  private echoG = Math.min(2, Math.max(0.002, parseFloat(stored('yumi-voice-echo') || '') || 0.1));
  private echoMin = Math.min(1, parseFloat(stored('yumi-voice-echo-min') || '') || 0.002);
  private echoN = 0;
  private barge: Barge | null = null;
  private probeAt = 0;
  private probing = false;
  private audibleMs = 0;
  private frameNo = 0;
  private probeHits = 0;
  private userLvl = 0;
  private strong = 0;
  private clipLv: number[] = [];
  private lvl: number[] = [];
  private stash: { frames: Float32Array[]; at: number } | null = null;
  private pre: Float32Array[] = [];
  private clip: Float32Array[] | null = null;
  private voicedMs = 0;
  private quietMs = 0;
  private clipMs = 0;
  private loudRun = 0;
  private lastLoudAt = 0;
  private spec: { text?: string | null; wait: number } | null = null;

  constructor(private readonly opts: {
    /** Where the API is and the caller's credentials; asked before every request, since a sign-in token is renewed. */
    access: () => YumiVoiceAccess;
    lang: YumiLang;
    /** Yumi shows a thread (or, with null, the thread list): the workspace opens it. */
    onShow: (channel: string | null) => void;
    onNotice: (notice: YumiNotice) => void;
  }) {
    this.lang = opts.lang;
  }

  // ── The card's side ────────────────────────────────────────────────────────

  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getView = (): YumiVoiceView => this.view;

  private set(change: Partial<YumiVoiceView>) {
    if (this.disposed) return;
    this.view = { ...this.view, ...change };
    this.listeners.forEach((notify) => notify());
  }

  private addLine(line: { kind: 'you' | 'yumi'; text: string } | { kind: 'note'; note: YumiNote }): number {
    const id = ++this.lineId;
    this.set({ lines: [...this.view.lines, { id, ...line } as YumiLine].slice(-LINES_KEPT) });
    return id;
  }
  private setLineText(id: number, text: string) {
    this.set({ lines: this.view.lines.map((l) => (l.id === id && l.kind !== 'note' ? { ...l, text } : l)) });
  }
  private removeLine(id: number) { this.set({ lines: this.view.lines.filter((l) => l.id !== id) }); }
  private note(note: YumiNote) { this.addLine({ kind: 'note', note }); }
  private log(kind: string, data: Record<string, unknown> = {}) {
    this.events.push({ kind, at: Math.round(now()), ...data });
    if (this.events.length > 300) this.events.shift();
  }

  private paintPending() {
    const p = this.pending;
    this.set({ pending: p && { kind: p.kind, title: p.kind === 'post' ? (this.byId(p.target)?.title || '') : p.title, agents: p.agents, text: p.text || p.title, approved: p.approved, left: p.left, total: p.total } });
  }

  /** Read the settings from the server and the threads; then Yumi says hello on the card. */
  async boot(): Promise<void> {
    try {
      const c = await this.call<{ enabled: boolean; voices?: string[]; rate?: number }>('config?network=' + encodeURIComponent(this.opts.access().network));
      if (this.disposed) return;
      if (!c.enabled || !c.voices?.length) { this.set({ ready: 'off' }); this.note({ code: 'notSetUp' }); return; }
      this.ttsRate = c.rate || 48000;
      const saved = stored('yumi-voice-voice');
      this.set({ voices: c.voices, voice: saved && c.voices.includes(saved) ? saved : c.voices[0] });
    } catch (e) {
      this.set({ ready: 'unreachable' }); this.note({ code: 'unreachable', detail: (e as Error).message }); return;
    }
    await this.loadState();
    if (this.disposed) return;
    this.stateTimer = setInterval(() => { void this.loadState(); }, STATE_EVERY_MS);
    this.set({ ready: 'ready' });
    this.addLine({ kind: 'yumi', text: LINE.greeting[this.lang] });
  }

  /** Open the microphone, or close it again. */
  toggle = (): void => { if (this.view.live) this.stopLive(true); else void this.startLive(); };

  setLang(lang: YumiLang, announce: boolean): void {
    if (lang === this.lang) return;
    this.lang = lang; this.hush();
    if (announce && this.view.live) { this.ensureOut(); this.speak(LINE.language[lang]); }
  }

  setVoice(voice: string): void {
    if (!this.view.voices.includes(voice)) return;
    this.hush(); store('yumi-voice-voice', voice); this.set({ voice });
    this.ensureOut(); this.speak(LINE.voice[this.lang]);
  }

  setSpeakAloud(on: boolean): void { this.set({ speakAloud: on }); if (!on) this.hush(); }

  setInterrupt(on: boolean): void { store('yumi-voice-interrupt', on ? 'on' : 'off'); this.set({ interrupt: on }); }

  /** The person opened a thread in the workspace by hand (or left the threads): that is what "this one" means now. */
  setScreen(channel: string | null): void {
    const id = channel && this.byId(channel) ? channel : null;
    this.focus = id; this.shown = id;
    this.wantedScreen = channel;
  }
  private wantedScreen: string | null = null;   // a thread the workspace shows that the engine has not read yet

  cancel = (): void => this.act({ action: 'cancel' });
  sendNow = (): void => this.act({ action: 'send_now' });

  /** Is Yumi's voice sounding (or about to) right now? */
  yumiSpeaking = (): boolean => (typeof speechSynthesis !== 'undefined' && speechSynthesis.speaking) || this.pendingSpeech > 0 || (!!this.outCtx && this.outCtx.currentTime < this.playhead);

  /** The person is speaking and Yumi is not: she is listening. */
  hearingNow = (): boolean => this.view.live && this.speaking && !this.yumiSpeaking();

  /** [loudness 0..1, brightness 0..1] of what Yumi is playing right now; null when her sound cannot be measured. */
  private faceT: Float32Array<ArrayBuffer> | null = null;
  private faceF: Uint8Array<ArrayBuffer> | null = null;
  voiceLevel(): [number, number] | null {
    const ana = this.outAna, ctx = this.outCtx;
    if (!ana || !ctx) return null;
    if (!this.faceT || !this.faceF) { this.faceT = new Float32Array(ana.fftSize); this.faceF = new Uint8Array(ana.frequencyBinCount); }
    ana.getFloatTimeDomainData(this.faceT);
    let s = 0;
    for (let i = 0; i < this.faceT.length; i++) s += this.faceT[i] * this.faceT[i];
    const rms = Math.sqrt(s / this.faceT.length);
    ana.getByteFrequencyData(this.faceF);
    const hz = ctx.sampleRate / ana.fftSize, cut = Math.round(1800 / hz), top = Math.round(6000 / hz);
    let lo = 1, hi = 0;
    for (let i = 2; i < top; i++) { if (i < cut) lo += this.faceF[i]; else hi += this.faceF[i]; }
    // Measured on the Aria voice: loudness 0.1 typical, 0.27 peak; brightness 1.2 to 1.9.
    return [Math.min(1, Math.pow(rms * 4.2, 0.8)), Math.max(0, Math.min(1, (hi / lo - 1.1) / 0.9))];
  }

  /** Stop everything: the microphone, her voice, the timers. A message still waiting is dropped, not sent. */
  dispose(): void {
    this.hush(); this.stopLive(false);
    if (this.stateTimer) clearInterval(this.stateTimer);
    if (this.pending?.tick) clearInterval(this.pending.tick);
    this.pending = null;
    if (this.flight) { this.flight.dead = true; this.flight.ctl.abort(); }
    void this.outCtx?.close().catch(() => {});
    this.outCtx = null;
    this.disposed = true; this.listeners.clear();
  }

  // ── The server ─────────────────────────────────────────────────────────────

  private url(path: string): string { return this.opts.access().api + '/v1/voice/chat/' + path; }
  private headers(extra?: Record<string, string>): Record<string, string> { return { ...this.opts.access().headers, ...extra }; }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const r = await fetch(this.url(path), { ...init, headers: this.headers(init?.headers as Record<string, string> | undefined) });
    const d = await r.json().catch(() => null);
    if (!r.ok || (d && d.code && d.code !== 200)) throw new Error((d && d.message) || `server ${r.status}`);
    return (d && d.data !== undefined ? d.data : d) as T;
  }
  private post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    return this.call<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ network: this.opts.access().network, ...body }) });
  }
  private hear(frames: Float32Array[], rate: number): Promise<{ text?: string }> {
    const f = new FormData();
    f.append('file', wav16k(frames, rate), 'speech.wav'); f.append('network', this.opts.access().network);
    return this.call<{ text?: string }>('hear', { method: 'POST', body: f });
  }

  private byId(id?: string | null): Thread | undefined { return id ? this.threads.find((t) => t.id === id) : undefined; }

  private async loadState(force = false): Promise<void> {
    try {
      const d = await this.call<{ threads?: Thread[]; agents?: string[] }>('state?network=' + encodeURIComponent(this.opts.access().network));
      const seen = JSON.stringify(d);
      if (!force && seen === this.stateSeen) return;
      this.stateSeen = seen;
      this.threads = d.threads || []; this.agents = d.agents || [];
      if (this.focus && !this.byId(this.focus)) this.focus = null;
      if (!this.focus && this.wantedScreen && this.byId(this.wantedScreen)) { this.focus = this.shown = this.wantedScreen; }
      if (this.pending) this.paintPending();
    } catch { /* the next look may succeed */ }
  }

  /** Yumi puts a thread on screen, or with null the thread list (the workspace then says which thread it shows). */
  private show(id: string | null) {
    if (!id) { this.opts.onShow(null); return; }
    this.focus = id; this.wantedScreen = id;
    if (id !== this.shown) { this.shown = id; this.opts.onShow(id); }
  }

  // ── Carrying out one action ────────────────────────────────────────────────

  private act(a: Action): void {
    const t = this.byId(a.target);
    switch (a.action) {
      case 'brief': case 'home':
        this.show(null); break;
      case 'show':
        if (t) this.show(t.id);
        break;
      case 'post':
        if (t && a.text) this.hold(t.id, a.text);
        break;
      case 'start': {
        const agents = (a.agents || []).filter((x) => this.agents.includes(x));
        // A new thread is never created on the spot. It is proposed and waits for the person's yes; when they asked for
        // a new thread in so many words (ok), it goes straight to the short wait.
        if (agents.length) this.propose(agents, (a.text || '').trim(), (a.title || '').trim(), !!a.ok);
        break;
      }
      case 'stop':
        if (t) this.post('act', { kind: 'stop', target: t.id }).catch((e: Error) => this.note({ code: 'notStopped', detail: e.message }));
        break;
      case 'cancel':
        if (this.pending) { clearInterval(this.pending.tick); this.pending = null; this.paintPending(); }
        break;
      case 'send_now':
        if (!this.pending) break;
        if (this.pending.kind === 'start' && !this.pending.approved) this.approve(); else this.deliver();
        break;
      default:
    }
  }

  private countdown(p: Pending, total: number) {
    p.left = total; p.total = total;
    this.paintPending();
    p.tick = setInterval(() => {
      p.left = (p.left ?? 0) - 0.1;
      if (p.left <= 0) this.deliver(); else this.paintPending();
    }, 100);
  }
  private hold(target: string, text: string) {
    if (this.pending) clearInterval(this.pending.tick);
    this.countdown(this.pending = { kind: 'post', target, text, agents: [], title: '', approved: false, left: null, total: HOLD_SECONDS, age: 0 }, HOLD_SECONDS);
  }
  private propose(agents: string[], text: string, title: string, ok: boolean) {
    if (this.pending) clearInterval(this.pending.tick);
    const p: Pending = this.pending = { kind: 'start', agents, text, title, approved: false, left: null, total: NEW_THREAD_SECONDS, age: 0 };
    this.log('thread_proposed', { agents, text, ok });
    if (ok) { this.approve(); return; }
    this.paintPending();
    p.tick = setInterval(() => {
      p.age += 1;
      if (p.age >= PROPOSAL_SECONDS && this.pending === p) { clearInterval(p.tick); this.pending = null; this.log('thread_proposal_expired'); this.opts.onNotice({ code: 'proposalExpired' }); this.paintPending(); }
    }, 1000);
  }
  private approve() {
    const p = this.pending;
    if (!p || p.kind !== 'start' || p.approved) return;
    clearInterval(p.tick); p.approved = true; this.log('thread_approved');
    this.countdown(p, NEW_THREAD_SECONDS);
  }
  private deliver() {
    const p = this.pending;
    if (!p) return;
    clearInterval(p.tick); this.pending = null; this.paintPending();
    const title = p.kind === 'post' ? this.byId(p.target)?.title || '' : p.title;
    const body = p.kind === 'start' ? { kind: 'start', agents: p.agents, text: p.text, title: p.title } : { kind: 'post', target: p.target, text: p.text };
    this.post<{ channel: string }>('act', body).then(async (d) => {
      this.log(p.kind === 'start' ? 'thread_created' : 'sent', { channel: d.channel });
      await this.loadState(true);
      if (this.disposed) return;
      if (this.byId(d.channel)) this.show(d.channel);
      this.opts.onNotice({ code: p.kind === 'start' ? 'started' : 'sent', title });
    }).catch((e: Error) => { this.opts.onNotice({ code: 'notSent', detail: e.message }); this.note({ code: 'notSent', detail: e.message }); });
  }

  // ── Yumi's voice ───────────────────────────────────────────────────────────

  private ensureOut() {
    if (!this.outCtx) {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.outCtx = new Ctx();
      this.outGain = this.outCtx.createGain(); this.outAna = this.outCtx.createAnalyser(); this.outAna.fftSize = 1024;
      this.outGain.connect(this.outAna); this.outAna.connect(this.outCtx.destination);
    }
    if (this.outCtx.state === 'suspended') void this.outCtx.resume();
  }

  /** How loud Yumi's own voice is at this moment (held for 300 ms, since her sound reaches the microphone a little late). */
  private outLevel(): number {
    if (!this.outAna) return 0;
    this.outAna.getFloatTimeDomainData(this.outBuf);
    let s = 0;
    for (let i = 0; i < this.outBuf.length; i++) s += this.outBuf[i] * this.outBuf[i];
    const v = Math.sqrt(s / this.outBuf.length), at = now();
    if (v >= this.outHeld || at - this.outHeldAt > 300) { this.outHeld = v; this.outHeldAt = at; }
    return this.outHeld;
  }

  private duck(on: boolean) { if (this.outGain && this.outCtx) this.outGain.gain.setTargetAtTime(on ? 0.18 : 1, this.outCtx.currentTime, 0.03); }

  /** Stop everything Yumi is saying or about to say. */
  private hush() {
    for (const w of this.yumiWords) w.end = Math.min(w.end, now());
    this.speakGen++;
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    for (const x of this.sources) { try { x.stop(); } catch { /* already ended */ } }
    this.sources = []; this.playhead = 0; this.pendingSpeech = 0; this.lastSpeak = Promise.resolve(); this.lastStarted = Promise.resolve();
    this.duck(false);
  }

  private firstSound(inMs: number) {
    const m = this.mark;
    if (!m || m.sound != null) return;
    m.sound = Math.round(now() + inMs - m.t0);
    this.timings.push(m);
  }

  /** The browser's built-in voice stands in when Yumi's own cannot be reached. */
  private browserSpeak(text: string) {
    if (typeof speechSynthesis === 'undefined') return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = isChinese(text) ? 'zh-CN' : 'en-US'; u.rate = 1.08; u.onstart = () => this.firstSound(0);
    speechSynthesis.speak(u);
  }

  private voiceTrouble(why: string) {                    // her own voice failed: say so once a minute
    if (this.troubleAt && now() - this.troubleAt < 60000) return;
    this.troubleAt = now();
    this.note({ code: 'voiceFallback', detail: why }); this.log('voice_fallback', { why });
  }

  /** One piece of a reply. The audio is fetched at once and played as it streams in, after the piece before it. */
  private speak(text: string) {
    if (!this.view.speakAloud) return;
    this.ensureOut();
    const ctx = this.outCtx!, gain = this.outGain!;
    const word: Word = { at: now(), text, end: Infinity };
    this.yumiWords.push(word);
    while (this.yumiWords.length > 60) this.yumiWords.shift();
    const gen = this.speakGen, ctl = new AbortController(), prev = this.lastSpeak, prevStarted = this.lastStarted;
    this.pendingSpeech++;
    // The voice model makes two pieces at a time at most. The next piece is only asked for once the one before has begun
    // to sound, so the first piece (which may need two takes) never waits behind pieces that are not due for seconds.
    let begun: () => void = () => {};
    this.lastStarted = new Promise<void>((res) => { begun = res; });
    const resp = prevStarted.then(() => {
      if (gen !== this.speakGen) throw stopped();
      return fetch(this.url('speak'), { method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }), signal: ctl.signal,
        body: JSON.stringify({ network: this.opts.access().network, text, voice: this.view.voice, lang: this.lang }) });
    });
    this.lastSpeak = (async () => {
      try {
        const r = await resp;
        if (!r.ok || !r.body) throw new Error(`voice ${r.status}`);
        const reader = r.body.getReader();
        let left = new Uint8Array(0), got = 0;
        await prev;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (gen !== this.speakGen) { ctl.abort(); return; }
          const bytes = new Uint8Array(left.length + value.length);
          bytes.set(left); bytes.set(value, left.length);
          const n = bytes.length >> 1;
          left = bytes.slice(n * 2);
          if (!n) continue;
          begun();
          if (!got) this.heardPieces.push(text);
          const view = new DataView(bytes.buffer, 0, n * 2), buf = ctx.createBuffer(1, n, this.ttsRate), ch = buf.getChannelData(0);
          for (let i = 0; i < n; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
          const src = ctx.createBufferSource();
          src.buffer = buf; src.connect(gain);
          const at = Math.max(this.playhead, ctx.currentTime + 0.03);
          src.start(at); this.playhead = at + buf.duration; this.sources.push(src); got += n;
          this.firstSound((at - ctx.currentTime) * 1000);
        }
        word.end = now() + Math.max(0, (this.playhead - ctx.currentTime) * 1000);
        if (!got) throw new Error('no audio');
      } catch (e) {
        if (gen === this.speakGen && (e as Error).name !== 'AbortError') { this.voiceTrouble((e as Error).message); this.browserSpeak(text); }
      } finally {
        begun();
        if (word.end === Infinity) word.end = now();
        if (gen === this.speakGen) this.pendingSpeech = Math.max(0, this.pendingSpeech - 1);
      }
    })();
  }

  private herNow(): string {
    return this.yumiWords.filter((w) => now() < w.end + 3000 && now() - w.at < 300000).map((w) => w.text).join(' ');
  }

  // ── One turn: speech → transcript → Yumi's reply and its actions ───────────

  // A sentence, a short pause, then more: the first part has already gone to Yumi by the time the person goes on. While
  // her answer has done nothing yet, new speech puts it on hold; if the speech is real, the answer is thrown away and both
  // parts go to her as one sentence; if it was only a noise, the held answer carries on.
  private holdFlight() {
    const fl = this.flight;
    // An answer that has acted in a thread stands. One that only spoke (often a question back, because the sentence was
    // not finished) can still be withdrawn for a little longer.
    if (!fl || fl.dead || fl.did || fl.held || !fl.voiced || now() - fl.stoppedAt > (fl.acted ? JOIN_SPOKEN_MS : JOIN_MS)) return;
    fl.held = true; this.joining = fl;
  }
  private releaseFlight() {
    const fl = this.joining;
    this.joining = null;
    if (!fl || fl.dead || !fl.held) return;
    fl.held = false; fl.resume(); this.log('join_released', { said: fl.said });
  }
  private joinFlight(it: Utterance) {                    // the earlier words go in front, when this utterance continues them
    const fl = this.joining;
    this.joining = null;
    if (!fl || fl.dead || !fl.held) return;
    if (!fl.said) { fl.held = false; fl.resume(); return; }   // the first part is not even transcribed yet: leave the two apart
    fl.dead = true; fl.drop(); it.before = fl.said; this.log('joined', { first: fl.said, then: it.text ?? null });
  }

  private talkingNow(): boolean { return this.speaking || this.queue.length > 0; }

  private async turn(form: FormData, info: Utterance): Promise<void> {
    this.busy = true; this.set({ thinking: true });
    form.append('network', this.opts.access().network); form.append('lang', this.lang);
    const p = this.pending;
    form.append('screen', JSON.stringify({ focus: this.focus, pending: p && { kind: p.kind, target: p.target, text: p.text, agents: p.agents, title: p.title, approved: p.approved } }));
    form.append('history', JSON.stringify(this.history.slice(-16)));
    const t0 = now();
    const fl: Flight = this.flight = { held: false, dead: false, acted: false, did: false, buf: [], said: info.fullText || '', voiced: info.voiced, stoppedAt: info.stoppedAt || 0, ctl: new AbortController(), resume: () => {}, drop: () => {} };
    fl.drop = () => { fl.ctl.abort(); };
    try {
      const r = await fetch(this.url('live'), { method: 'POST', headers: this.headers(), body: form, signal: fl.ctl.signal });
      if (!r.ok || !r.body) {
        let why = `server ${r.status}`;
        try { why = (await r.json()).message || why; } catch { /* not JSON */ }
        throw new Error(why);
      }
      void this.loadState();   // an action may name a thread that appeared since the last look
      // The reply arrives piece by piece: the line fills in as it comes and each finished sentence is spoken at once.
      const reader = r.body.getReader(), dec = new TextDecoder();
      let buf = '', said = '', mine: number | null = null, yumi: number | null = null, text = '', unspoken = '', spokeAny = false, myGen = this.speakGen, dropped = false;
      const quiet = this.talkingNow();
      const speakOut = (force: boolean) => {
        for (;;) {
          const cut = nextPiece(unspoken, !spokeAny);
          const piece = cut || (force ? unspoken : '');
          if (!piece) break;
          unspoken = unspoken.slice(piece.length);
          // After an interruption the rest stays unspoken.
          if (piece.trim() && !quiet && this.speakGen === myGen) { this.speak(piece.trim()); spokeAny = true; }
          if (!cut) break;
        }
      };
      const apply = (d: LiveEvent) => {
        if (dropped) return;
        if (d.said !== undefined) {
          said = d.said; fl.said = said; this.heardPieces = [];
          if (!said) { this.log('nothing_heard'); return; }   // a noise, not speech: no line on the card for it
          if (info.barge && BARE_STOP.test(said.trim())) { dropped = true; fl.dead = true; fl.ctl.abort(); this.note({ code: 'stoppedByWord', detail: said.trim() }); this.log('stopped_only', { text: said }); return; }
          if (info.barge && info.barge.withOut >= 3 && heardOwnWords(said, this.herNow())) { this.learnEcho(info.barge); dropped = true; this.log('barge_dropped', { why: 'echo (late)', text: said }); this.note({ code: 'ownVoice' }); return; }
          mine = this.addLine({ kind: 'you', text: said });
          this.history.push({ role: 'user', content: said });
          if (!quiet) this.hush();
          myGen = this.speakGen;
          this.mark = { t0: info.stoppedAt || t0, said, wait: info.wait };
        } else if (d.delta) {
          if (this.mark && this.mark.words == null) this.mark.words = Math.round(now() - this.mark.t0);
          text += d.delta; unspoken += d.delta;
          if (yumi == null && text.trim()) yumi = this.addLine({ kind: 'yumi', text: '' });
          if (yumi != null) this.setLineText(yumi, text.trim());
          speakOut(false);
        } else if (d.error) {
          this.note({ code: 'error', detail: d.error });
        } else if (d.actions) {
          speakOut(true);
          fl.acted = true; fl.did = d.actions.length > 0; fl.raw = d.raw;
          for (const a of d.actions) this.act(a);
          if (d.raw) this.history.push({ role: 'assistant', content: d.raw });   // kept in the model's own format, so later turns keep to it
          if (said && !text.trim() && !d.actions.length) this.note({ code: 'stayedQuiet' });
          if (!text.trim() || quiet || !this.view.speakAloud) this.mark = null;   // nothing spoken: no first sound to time
        }
      };
      const onEvent = (d: LiveEvent) => {
        if (fl.dead) return;
        if (fl.held) { if (d.said) fl.said = d.said; fl.buf.push(d); return; }
        apply(d);
      };
      fl.resume = () => {                                // the hold was a false alarm: everything that waited goes ahead
        myGen = this.speakGen;
        const waiting = fl.buf;
        fl.buf = []; waiting.forEach(apply);
      };
      fl.drop = () => {                                  // the person went on talking: this answer never happened
        this.hush(); fl.ctl.abort();
        if (mine != null) this.removeLine(mine);
        if (yumi != null) this.removeLine(yumi);
        let last = this.history[this.history.length - 1];
        if (last && last.role === 'assistant' && fl.raw && last.content === fl.raw) { this.history.pop(); last = this.history[this.history.length - 1]; }
        if (last && last.role === 'user' && last.content === said) this.history.pop();
        this.mark = null;
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.trim()) onEvent(JSON.parse(line) as LiveEvent);
        }
      }
    } catch (e) {
      if (!fl.dead && !this.disposed) this.note({ code: 'error', detail: (e as Error).message });
    }
    this.busy = false; this.set({ thinking: false });
  }

  private async pump(): Promise<void> {
    if (this.busy || !this.queue.length) return;
    const it = this.queue.shift()!, form = new FormData();
    if (it.text !== undefined) { it.fullText = ((it.before ? it.before + ' ' : '') + it.text).trim(); form.append('text', it.fullText); }
    else { form.append('file', wav16k(it.frames || [], it.rate || this.micRate), 'speech.wav'); if (it.before) form.append('before', it.before); }
    if (this.cutNote && it.barge) form.append('cut', this.cutNote);
    this.cutNote = '';
    await this.turn(form, it);
    void this.pump();
  }

  // ── The open microphone ────────────────────────────────────────────────────

  private async startLive(): Promise<void> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch { this.set({ micBlocked: true }); return; }
    if (this.disposed) { stream.getTracks().forEach((t) => t.stop()); return; }
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = this.micCtx = new Ctx();
    this.stream = stream;
    const src = ctx.createMediaStreamSource(stream);
    // ScriptProcessorNode is deprecated but works everywhere; the frame size matters to the timings above.
    const node = this.micNode = ctx.createScriptProcessor(MIC_FRAME, 1, 1);
    node.onaudioprocess = (e) => { if (this.view.live) this.onFrame(new Float32Array(e.inputBuffer.getChannelData(0)), ctx.sampleRate); };
    const sink = ctx.createGain();
    sink.gain.value = 0;                                 // nothing of the microphone is played back
    src.connect(node); node.connect(sink); sink.connect(ctx.destination);
    this.ensureOut();
    this.set({ live: true, muted: false, micBlocked: false, hearing: false });
  }

  private stopLive(byPerson: boolean) {
    this.speaking = false; this.clip = null; this.pre = [];
    this.micNode?.disconnect();
    void this.micCtx?.close().catch(() => {});
    this.stream?.getTracks().forEach((t) => t.stop());
    this.micNode = null; this.micCtx = null; this.stream = null;
    if (this.view.live) this.set({ live: false, muted: byPerson, hearing: false });
  }

  private setSpeaking(on: boolean) {
    this.speaking = on;
    if (this.view.hearing !== on) this.set({ hearing: on });
  }

  private learnEcho(b: Barge | null) {                   // her voice got through: raise the bar to what was just measured
    this.echoMin = Math.min(0.3, Math.max(this.echoMin * 1.3, (b?.peak || 0) / 2));
    this.echoG = Math.min(0.8, Math.max(this.echoG, this.echoMin));
    store('yumi-voice-echo-min', String(this.echoMin)); store('yumi-voice-echo', String(this.echoG));
  }

  private interruptYumi(why: string) {
    if (this.barge) this.barge.hard = true;
    if (this.yumiSpeaking()) this.cutNote = this.heardPieces.join(' ') || '(nothing yet)';
    this.log('interrupt', { why, echoG: +this.echoG.toFixed(4) });
    this.hush();
  }

  // Where her voice reaches the microphone loudly (loudspeakers, no echo cancelling), a person speaking at a normal level
  // stays under the bar. So while she speaks and the microphone hears something, the last second and a half is transcribed
  // about once a second: words that are not hers mean the person is speaking, and she stops.
  private listenThrough(ms: number, rms: number, base: number) {
    if (rms > base * 1.5) this.audibleMs += ms;
    const at = now();
    if (this.probing || at - this.probeAt < 700) return;
    const heard = this.audibleMs;
    this.audibleMs = 0; this.probeAt = at;
    if (heard < 300 || this.pre.length < 20) return;
    this.probing = true;
    const frameAt = this.frameNo, frames = this.pre.slice();
    this.hear(frames, this.micRate).then((d) => {
      this.probing = false;
      const t = (d.text || '').trim(), hers = this.herNow(), x = notHers(t, hers);
      if (!t || this.clip || !this.yumiSpeaking() || BACKCHANNEL.test(t) || x.n < 3 || x.n / x.of < 0.4 || soundsLikeHers(t, hers)) { this.probeHits = 0; return; }
      if (++this.probeHits < 2) { this.probeAt = 0; return; }   // the recogniser can mishear her own voice once: only two in a row count
      this.probeHits = 0;
      this.log('heard_through', { text: t, notHers: x.n, of: x.of });
      this.barge = { hard: false, peak: 0, withOut: 0, through: true };
      this.interruptYumi('heard through her voice: ' + t);
      this.clip = frames.concat(this.pre.slice(-Math.min(this.pre.length, this.frameNo - frameAt) || this.pre.length));
      this.pre = []; this.quietMs = 0; this.voicedMs = MIN_SPEECH_MS; this.clipMs = this.clip.length * 43; this.loudRun = 0; this.spec = null; this.lastLoudAt = now();
      this.setSpeaking(true);
    }).catch(() => { this.probing = false; });
  }

  // Half a second into speech over Yumi, what was said so far is transcribed: real words stop her at once, a listening
  // noise leaves her talking, and her own words mean the microphone is hearing her.
  private peekBarge() {
    const b = this.barge;
    if (!b || !this.clip) return;
    b.peeked = true;
    this.hear(this.clip.slice(), this.micRate).then((d) => {
      if (this.barge !== b || b.hard) return;
      const t = (d.text || '').trim();
      if (!t) return;
      if (heardOwnWords(t, this.herNow())) { b.echoish = true; b.peekAt = this.voicedMs + 350; b.peeked = (b.peeks = (b.peeks || 0) + 1) >= 4; return; }   // only her own words so far: look again shortly
      if (BACKCHANNEL.test(t)) { b.soft = true; return; }   // "yeah" so far: wait and see whether more follows
      this.interruptYumi('heard: ' + t);
    }).catch(() => {});
  }

  // At the first short pause the speech so far is sent to be transcribed, before it is certain the person has finished.
  private hearEarly() {
    if (!this.clip) return;
    const my: { text?: string | null; wait: number } = this.spec = { text: undefined, wait: UNSURE_MS };
    this.hear(this.clip.slice(), this.micRate).then((d) => {
      if (this.spec !== my) return;                      // the person went on talking: this transcript is stale
      my.text = d.text || ''; my.wait = looksDone(my.text) ? DONE_MS : UNSURE_MS;
    }).catch(() => { if (this.spec === my) my.text = null; });
  }

  // "Yes.", "Open ...": under 280 ms of sound would be dropped as a click. The clip is kept for two seconds, to be put in
  // front of what the person says next, and if nothing follows and the recogniser hears a word in it, it is a turn.
  private shortClip(it: Utterance) {
    const my = this.stash = { frames: it.frames || [], at: now() };
    this.hear(my.frames, it.rate || this.micRate).then((d) => {
      const t = (d.text || '').trim();
      if (this.stash !== my || this.clip) return;        // the person went on: it is already in front of the new clip
      this.stash = null;
      if (!t || !hasWord(t)) { this.releaseFlight(); return; }
      it.text = t; this.log('short_turn', { text: t });
      if (BACKCHANNEL.test(t) && this.yumiSpeaking()) { this.releaseFlight(); return; }
      this.joinFlight(it); this.queue.push(it); void this.pump();
    }).catch(() => { if (this.stash === my) this.stash = null; this.releaseFlight(); });
  }

  private endOfTurn() {
    const spec = this.spec;
    const it: Utterance = { voiced: true, stoppedAt: this.lastLoudAt, wait: Math.round(now() - this.lastLoudAt), frames: this.clip || [], rate: this.micRate,
      text: spec && typeof spec.text === 'string' ? spec.text : undefined };
    const spoken = this.voicedMs, b = this.barge;
    this.clip = null; this.voicedMs = 0; this.loudRun = 0; this.spec = null; this.barge = null;
    this.setSpeaking(false);
    const word = typeof it.text === 'string' && hasWord(it.text);   // short, but the recogniser heard a word in it
    if (!b && spoken >= SHORT_MS && spoken < MIN_SPEECH_MS && it.text === undefined) { this.shortClip(it); return; }
    if ((spoken < MIN_SPEECH_MS && !(word && spoken >= SHORT_MS)) || it.text === '') {   // a click, a cough, or nothing intelligible
      this.releaseFlight();
      if (b) {
        this.pre = (it.frames || []).slice(-36);         // kept: these may be the quiet first words of what comes next
        this.echoG = Math.min(0.8, Math.max(this.echoG, Math.min(b.peak / 2, this.echoG * 2)));
        this.duck(false); this.log('barge_dropped', { why: 'no speech', ms: Math.round(spoken) });
      }
      return;
    }
    if (b) {                                             // this began while Yumi was speaking
      const t = typeof it.text === 'string' ? it.text : null;
      if (t !== null && b.withOut >= 3 && heardOwnWords(t, this.herNow())) {   // her own voice came back through the microphone: not the person
        this.learnEcho(b); this.duck(false); this.releaseFlight(); this.log('barge_dropped', { why: 'echo', text: t });
        return;
      }
      if (!b.hard && t !== null && BACKCHANNEL.test(t.trim())) { this.duck(false); this.releaseFlight(); this.log('barge_dropped', { why: 'listening noise', text: t }); return; }   // "yeah", "嗯": she carries on
      if (!b.hard) this.interruptYumi('short: ' + (t || '(not transcribed yet)'));
      it.barge = b;
      if (typeof it.text === 'string') it.text = stripOwn(it.text, this.herNow());
      if (typeof it.text === 'string' && BARE_STOP.test(it.text.trim())) { this.releaseFlight(); this.cutNote = ''; this.note({ code: 'stoppedByWord', detail: it.text.trim() }); this.log('stopped_only', { text: it.text }); return; }
    }
    if (this.clipLv.length > 8) {
      const v = this.clipLv.slice().sort((x, y) => x - y)[Math.floor(this.clipLv.length * 0.8)];
      this.userLvl = v > this.userLvl ? v : this.userLvl * 0.8 + v * 0.2;
    }
    this.joinFlight(it);
    this.queue.push(it); void this.pump();
  }

  private onFrame(frame: Float32Array, rate: number) {
    const ms = frame.length / rate * 1000;
    this.micRate = rate; this.frameNo++;
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    const yumi = this.yumiSpeaking();
    if (yumi) this.deafUntil = now() + AFTER_YUMI_MS;
    const overYumi = yumi || now() < this.deafUntil, out = overYumi ? this.outLevel() : 0;
    if (overYumi && !this.view.interrupt && !this.clip) { this.pre = []; this.loudRun = 0; return; }   // she does not listen to herself
    // The room's level. `noise` is learnt while nobody speaks, but a fan or a crowd that starts up is louder than the bar
    // and would count as speech for ever. So the quietest moment of the last two seconds is tracked too: speech always has
    // gaps, a steady noise has none, and the bar rises above it.
    const lvl = this.lvl;
    if (!overYumi) { lvl.push(rms); if (lvl.length > 140) lvl.shift(); }
    let floor = 1;
    for (let i = Math.max(2, this.clip ? 0 : lvl.length - 48); i < lvl.length; i++) floor = Math.min(floor, (lvl[i] + lvl[i - 1] + lvl[i - 2]) / 3);
    if (lvl.length < 24) floor = 0;
    const base = Math.max(0.006, this.noise * 2.0, floor * 2.6);
    // Speaking over Yumi has to be clearly louder and longer than her own voice leaking back into the microphone. Other
    // people talking nearby are speech too, and Yumi once acted on a sentence she overheard. They are further from the
    // microphone, so a new utterance has to start at a good part of the level the person themself speaks at.
    if (!this.clip) this.userLvl *= 0.9995;              // forgotten within a minute or so, in case the person moves away or speaks lower
    const gate = Math.max(base, Math.min(0.04, this.userLvl * 0.6));
    const loud = rms > (overYumi ? Math.max(base * 1.5, this.echoG * out * 3) : base);
    if (!this.clip) this.strong = loud ? this.strong + (rms > gate ? 1 : 0) : 0;   // frames of this run that reach the person's own level
    if (this.clip && rms > base) this.clipLv.push(rms);
    if (overYumi && !this.clip && !loud && out > 0.03) {   // learn how much of her voice the microphone picks up, from sound that is not the person
      const r = rms / out;
      this.echoG = Math.min(0.8, Math.max(this.echoMin, this.echoG * (r > this.echoG ? 1.15 : r < this.echoG / 4 ? 0.88 : 0.985)));
      if (++this.echoN % 100 === 0) store('yumi-voice-echo', String(this.echoG));
    }
    this.loudRun = loud ? this.loudRun + ms : 0;
    if (!this.clip) {
      if (!loud && !overYumi) this.noise = this.noise * 0.95 + rms * 0.05;   // the room's own level, learnt while nobody speaks
      if (floor > this.noise && !overYumi) this.noise = this.noise * 0.9 + floor * 0.1;
      this.pre.push(frame);
      while (this.pre.length * ms > (overYumi ? 1500 : PRE_ROLL_MS)) this.pre.shift();   // over Yumi the first words are only noticed late: keep more of what came before
      if (yumi && this.view.interrupt) this.listenThrough(ms, rms, base);
      if (this.loudRun >= (overYumi ? BARGE_START_MS : 120) && (overYumi || this.strong >= 3 || this.userLvl * 0.6 < base)) {   // speech has started
        if (overYumi) {                                  // turn her down first
          this.barge = { hard: false, peak: 0, withOut: out > 0.02 ? 3 : 0 };
          this.duck(true); store('yumi-voice-echo', String(this.echoG));
          this.log('barge_start', { rms: +rms.toFixed(4), out: +out.toFixed(4), echoG: +this.echoG.toFixed(4), base: +base.toFixed(4) });
        }
        this.holdFlight();
        this.clip = this.pre.slice(); this.pre = []; this.clipLv = [];
        if (this.stash && now() - this.stash.at < 2500) this.clip = this.stash.frames.concat(this.clip);   // the short word said just before belongs to this
        this.stash = null; this.quietMs = 0; this.voicedMs = this.loudRun; this.clipMs = this.loudRun; this.spec = null; this.lastLoudAt = now();
        this.setSpeaking(true);
      }
      return;
    }
    this.clip.push(frame); this.clipMs += ms;
    if (loud) { this.voicedMs += ms; this.lastLoudAt = now(); if (this.loudRun >= 120) { this.quietMs = 0; this.spec = null; } }
    else this.quietMs += ms;
    const b = this.barge;
    if (b && overYumi && out > 0.03) { b.peak = Math.max(b.peak, rms / out); if (loud) b.withOut++; }
    if (b && !b.hard && !b.peeked && this.voicedMs >= (b.peekAt || BARGE_PEEK_MS)) this.peekBarge();
    if (b && !b.hard && !b.echoish && this.voicedMs >= BARGE_SURE_MS * (b.soft ? 1.6 : 1)) this.interruptYumi('kept speaking');   // clearly the person: she stops
    const spec = this.spec;
    if (this.voicedMs < MIN_SPEECH_MS && !(spec && typeof spec.text === 'string' && hasWord(spec.text)) && this.quietMs >= 600) { this.endOfTurn(); return; }
    if (this.voicedMs >= SHORT_MS && this.quietMs >= SPEC_MS && !this.spec) this.hearEarly();
    const wait = this.spec && typeof this.spec.text === 'string' ? this.spec.wait : UNSURE_MS;
    if (this.quietMs >= wait || this.clipMs >= MAX_UTTER_MS) this.endOfTurn();
  }
}
