'use client';

/**
 * Talking with Yumi by voice: the entry in the rail and a small card over the bottom of the left sidebar.
 *
 * The workspace stays as it is, and its right side stays its own. Yumi sits in a card above the sidebar's footer
 * rows, and what she "shows" is shown by the workspace itself: she opens the real thread in the real thread view.
 * The card is voice only: one click on her face opens the microphone, and from then on the person just talks. The
 * listening, the turn-taking and her voice live in the engine (lib/voice/yumi-voice-engine.ts); this file is the
 * card around it, and tells the engine which thread is on screen and which language to speak.
 */
import * as React from 'react';
import { AudioLines, SlidersHorizontal, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SidebarMenuButton, SidebarMenuItem } from '@/components/ui/sidebar';
import { Switch } from '@/components/ui/switch';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { workspaceApi } from '@/lib/api';
import { useWorkspace } from '@/lib/workspace-context';
import { useLayout } from '@/components/layout/layout-context';
import { useI18n, useT, type TranslateFn } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { YumiVoiceEngine, type YumiLang, type YumiLine, type YumiNote, type YumiVoiceView } from '@/lib/voice/yumi-voice-engine';
import { YumiFace } from './yumi-face';

// Whether the card is open: one value shared by the rail entry and the card.
let panelOpen = false;
const listeners = new Set<() => void>();
function setPanelOpen(open: boolean) {
  panelOpen = open;
  listeners.forEach((notify) => notify());
}
function usePanelOpen(): boolean {
  return React.useSyncExternalStore(
    (notify) => { listeners.add(notify); return () => { listeners.delete(notify); }; },
    () => panelOpen,
    () => false,
  );
}

/** Is voice chat set up on this server? Asked once per workspace. */
function useVoiceChatEnabled(): boolean {
  const { workspace } = useWorkspace();
  const workspaceId = workspace?.workspaceId;
  const [enabled, setEnabled] = React.useState(false);
  React.useEffect(() => {
    let active = true;
    if (!workspaceId || !workspaceApi.isConfigured()) return;
    workspaceApi.getVoiceChatConfig().then((c) => { if (active) setEnabled(!!c.enabled); }).catch(() => { if (active) setEnabled(false); });
    return () => { active = false; };
  }, [workspaceId]);
  return enabled;
}

export function YumiVoiceButton({ showLabels }: { showLabels: boolean }) {
  const t = useT();
  const enabled = useVoiceChatEnabled();
  const open = usePanelOpen();
  if (!enabled) return null;
  const label = t('nav.talkToYumi');
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        aria-label={label}
        aria-pressed={open}
        isActive={open}
        tooltip={{ children: label, hidden: showLabels }}
        className={cn(!showLabels && 'justify-center!')}
        onClick={() => setPanelOpen(!open)}
      >
        <AudioLines />{showLabels && <span className="truncate">{label}</span>}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** Marks where the sidebar's footer rows begin; the card sits just above this line. */
export function YumiVoiceAnchor() {
  return <span data-yumi-voice-anchor aria-hidden className="block h-0 w-full" />;
}

const CARD_GAP = 8;
const LANGUAGE_KEY = 'yumi-voice-language';
type LanguageChoice = 'auto' | YumiLang;

const langOf = (locale: string): YumiLang => (/^zh/i.test(locale) ? 'zh' : 'en');
const storedChoice = (): LanguageChoice => {
  try { const v = window.localStorage.getItem(LANGUAGE_KEY); return v === 'en' || v === 'zh' ? v : 'auto'; } catch { return 'auto'; }
};

const NO_ENGINE: YumiVoiceView = { ready: 'loading', live: false, muted: false, micBlocked: false, hearing: false, thinking: false, lines: [], pending: null, voices: [], voice: '', speakAloud: true, interrupt: true };
const noSubscription = () => () => {};
function useEngineView(engine: YumiVoiceEngine | null): YumiVoiceView {
  return React.useSyncExternalStore(engine ? engine.subscribe : noSubscription, engine ? engine.getView : () => NO_ENGINE, () => NO_ENGINE);
}

function noteText(t: TranslateFn, note: YumiNote): string {
  return t(`voiceChat.note.${note.code}`, 'detail' in note ? { detail: note.detail } : undefined);
}

function hintText(t: TranslateFn, view: YumiVoiceView): string {
  if (view.ready === 'loading') return t('voiceChat.connecting');
  if (view.ready !== 'ready') return '';
  if (view.micBlocked) return t('voiceChat.micBlocked');
  if (!view.live) return view.muted ? t('voiceChat.muted') : t('voiceChat.start');
  if (view.thinking) return t('voiceChat.thinking');
  if (view.hearing) return t('voiceChat.listening');
  return t('voiceChat.justTalk');
}

export function YumiVoicePanel() {
  const open = usePanelOpen();
  // Mounted only while open: closing the card closes the microphone and drops the conversation.
  return open ? <YumiVoiceCard /> : null;
}

function YumiVoiceCard() {
  const t = useT();
  const { locale } = useI18n();
  const { currentSessionId, setCurrentSessionId } = useWorkspace();
  const { viewMode, openView } = useLayout();
  const [engine, setEngine] = React.useState<YumiVoiceEngine | null>(null);
  const view = useEngineView(engine);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  // Yumi speaks the language the person set for the workspace, unless they pick one here.
  const [choice, setChoice] = React.useState<LanguageChoice>(storedChoice);
  const lang = choice === 'auto' ? langOf(locale) : choice;
  const [bottom, setBottom] = React.useState(CARD_GAP);
  const lines = React.useRef<HTMLDivElement>(null);

  // What the engine calls back into: always the latest, without making a new engine.
  const hooks = React.useRef({ t, openView, setCurrentSessionId, lang });
  hooks.current = { t, openView, setCurrentSessionId, lang };

  React.useEffect(() => {
    const made = new YumiVoiceEngine({
      access: () => workspaceApi.voiceChatAccess(),
      lang: hooks.current.lang,
      onShow: (channel) => {
        hooks.current.openView('threads');
        if (channel) hooks.current.setCurrentSessionId(channel, { skipFocus: true });
      },
      onNotice: (notice) => {
        const say = hooks.current.t;
        if (notice.code === 'notSent') toast.error(say('voiceChat.note.notSent', { detail: notice.detail }));
        else if (notice.code === 'proposalExpired') toast(say('voiceChat.notStarted'));
        else toast(notice.title ? say(notice.code === 'sent' ? 'voiceChat.sentTo' : 'voiceChat.startedTitled', { title: notice.title }) : say(notice.code === 'sent' ? 'voiceChat.sent' : 'voiceChat.started'));
      },
    });
    setEngine(made);
    void made.boot();
    // For measuring a spoken turn from the browser console or a test: set localStorage['yumi-voice-debug'].
    const debug = (() => { try { return !!window.localStorage.getItem('yumi-voice-debug'); } catch { return false; } })();
    if (debug) (window as unknown as { __yumiVoice?: YumiVoiceEngine }).__yumiVoice = made;
    return () => { made.dispose(); setEngine(null); };
  }, []);

  React.useEffect(() => { engine?.setLang(lang, true); }, [engine, lang]);

  // The thread on the workspace's screen is what "this one" means to Yumi.
  const onScreen = viewMode === 'threads' ? currentSessionId : null;
  React.useEffect(() => { engine?.setScreen(onScreen ?? null); }, [engine, onScreen]);

  // Keep the newest line in sight.
  React.useEffect(() => { const el = lines.current; if (el) el.scrollTop = el.scrollHeight; }, [view.lines]);

  // Sit just above the sidebar's footer rows, wherever they are (they move when the window or the footer changes).
  React.useLayoutEffect(() => {
    const place = () => {
      const top = document.querySelector('[data-yumi-voice-anchor]')?.getBoundingClientRect().top;
      setBottom(top && top > 0 ? Math.max(CARD_GAP, window.innerHeight - top + CARD_GAP) : CARD_GAP);
    };
    place();
    window.addEventListener('resize', place);
    const footer = document.querySelector('[data-yumi-voice-anchor]')?.parentElement;
    const watch = footer && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null;
    if (footer && watch) watch.observe(footer);
    return () => { window.removeEventListener('resize', place); watch?.disconnect(); };
  }, []);

  const chooseLanguage = (value: string) => {
    const next: LanguageChoice = value === 'en' || value === 'zh' ? value : 'auto';
    setChoice(next);
    try { window.localStorage.setItem(LANGUAGE_KEY, next); } catch { /* private mode */ }
  };

  const usable = view.ready === 'ready';
  const pending = view.pending;
  const proposal = pending?.kind === 'start' && !pending.approved;
  const lastIds = view.lines.slice(-2).map((l) => l.id);

  return (
    <aside
      aria-label={t('nav.talkToYumi')}
      className="fixed start-2 z-40 flex w-80 max-w-[calc(100vw-1rem)] flex-col overflow-y-auto rounded-xl border bg-card p-3 text-card-foreground shadow-lg"
      style={{ bottom, maxHeight: `calc(100vh - ${bottom + 16}px)` }}
    >
      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={!usable}
          aria-pressed={view.live}
          aria-label={view.live ? t('voiceChat.mute') : t('voiceChat.unmute')}
          onClick={() => engine?.toggle()}
          className="size-13 shrink-0 cursor-pointer rounded-full p-0.5 outline-none transition-transform hover:scale-[1.03] focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-default disabled:hover:scale-100"
        >
          <YumiFace engine={engine} className="block size-full" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">Yumi</div>
          <div className="text-xs leading-snug text-muted-foreground" aria-live="polite">{hintText(t, view)}</div>
        </div>
        <div className="-me-1.5 -mt-1 flex self-start">
          <WithTooltip label={t('voiceChat.settings')}>
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={t('voiceChat.settings')} aria-expanded={settingsOpen} onClick={() => setSettingsOpen((on) => !on)}>
              <SlidersHorizontal />
            </Button>
          </WithTooltip>
          <WithTooltip label={t('common.close')}>
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={t('common.close')} onClick={() => setPanelOpen(false)}>
              <X />
            </Button>
          </WithTooltip>
        </div>
      </div>

      {view.lines.length > 0 && (
        <div ref={lines} aria-live="polite" className="mt-2 flex max-h-40 flex-col gap-2 overflow-y-auto px-0.5 pt-1 [scrollbar-width:none] [mask-image:linear-gradient(to_bottom,transparent,black_1rem)]">
          {view.lines.map((line) => <Line key={line.id} line={line} recent={lastIds.includes(line.id)} t={t} />)}
        </div>
      )}

      {pending && (
        <div className="mt-2.5 overflow-hidden rounded-lg border bg-background">
          {/* A line that runs out: the time left before the message goes. */}
          <div className="h-0.5 bg-foreground/70 transition-[width] duration-100 ease-linear" style={{ width: pending.left == null ? '100%' : `${Math.max(0, pending.left / pending.total) * 100}%` }} />
          <div className="p-2.5">
            <div className="text-xs text-muted-foreground">
              {pending.kind === 'post'
                ? t('voiceChat.sendingTo', { title: pending.title || t('voiceChat.theThread') })
                : t(pending.approved ? 'voiceChat.startingWith' : 'voiceChat.newThreadWith', { agents: pending.agents.join(', ') })}
              {pending.left != null && <span className="tabular-nums"> · {t('voiceChat.seconds', { count: Math.ceil(pending.left) })}</span>}
            </div>
            <div className="mt-1 text-sm leading-snug">{pending.text}</div>
            <div className="mt-2.5 flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => engine?.cancel()}>{t('common.cancel')}</Button>
              <Button size="sm" onClick={() => engine?.sendNow()}>
                {proposal ? t('voiceChat.yesStart') : pending.kind === 'start' ? t('voiceChat.startNow') : t('voiceChat.sendNow')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <div className="mt-2.5 flex flex-col gap-2 border-t pt-2.5 text-sm">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="yumi-voice-language" className="font-normal">{t('voiceChat.language')}</Label>
            <Select value={choice} onValueChange={chooseLanguage}>
              <SelectTrigger size="sm" id="yumi-voice-language" className="w-32"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t('voiceChat.languageAuto')}</SelectItem>
                <SelectItem value="en">English</SelectItem>
                <SelectItem value="zh">中文</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {view.voices.length > 1 && (
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="yumi-voice-voice" className="font-normal">{t('voiceChat.voice')}</Label>
              <Select value={view.voice} onValueChange={(v) => engine?.setVoice(v)}>
                <SelectTrigger size="sm" id="yumi-voice-voice" className="w-32"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {view.voices.map((v) => <SelectItem key={v} value={v}>{v.charAt(0).toUpperCase() + v.slice(1)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="yumi-voice-aloud" className="font-normal">{t('voiceChat.speakAloud')}</Label>
            <Switch id="yumi-voice-aloud" checked={view.speakAloud} onCheckedChange={(on) => engine?.setSpeakAloud(on)} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="yumi-voice-interrupt" className="font-normal" title={t('voiceChat.interruptHint')}>{t('voiceChat.interrupt')}</Label>
            <Switch id="yumi-voice-interrupt" checked={view.interrupt} onCheckedChange={(on) => engine?.setInterrupt(on)} />
          </div>
        </div>
      )}
    </aside>
  );
}

function Line({ line, recent, t }: { line: YumiLine; recent: boolean; t: TranslateFn }) {
  if (line.kind === 'note') return <p className="text-xs text-muted-foreground">{noteText(t, line.note)}</p>;
  if (line.kind === 'you') return <p className="text-[13px] leading-snug text-muted-foreground">{line.text}</p>;
  return <p className={cn('text-sm leading-snug text-pretty', !recent && 'text-muted-foreground')}>{line.text}</p>;
}
