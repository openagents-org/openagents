/** What the monitor view tells the speech server is on screen, so a spoken "open three" or a thread's name can be resolved. */
export interface VoiceScreen {
  tiles: { n: number; id: string; title: string; agents: string[]; working: boolean }[];
  other_threads: { id: string; title: string }[];
  agents: string[];
  open_thread: string | null;
  draft: string | null;
  search_results?: { n: number; id: string; title: string }[];
  /** The interface language. Speech is taken as English or Chinese; when the recogniser is unsure which, it leans this way. */
  ui_language?: 'en' | 'zh';
  /** Dictation comes first: with a thread open, a long phrase is text for the message box and is not looked at as a command. */
  dictation?: boolean;
}

/** One action for the monitor view to carry out. `target` is a thread id. */
export interface VoiceAction {
  action: 'open_thread' | 'close_thread' | 'reply' | 'dictate' | 'send' | 'cancel' | 'new_thread' | 'search'
    | 'scroll' | 'page' | 'stop_agent' | 'pause_listening' | 'none' | (string & {});
  target?: string;
  text?: string;
  query?: string;
  agents?: string[];
  direction?: string;
}

export interface VoiceResult {
  transcript: string;
  action: VoiceAction;
  ms?: Record<string, number> | null;
}
