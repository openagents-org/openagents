/** The names on screen, sent with a dictation recording so the recogniser spells thread and agent names right. The speech server may also take the older monitor fields. */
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
  /** The last few messages of the open thread, oldest first. People refer back to what was just said, so the
   *  recogniser reads these to spell the names and terms in them the way the thread does. */
  recent_messages?: { who: string; text: string }[];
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
  /** The language the speech was taken as: "English" or "Chinese". Older servers leave it out. */
  language?: string | null;
  action: VoiceAction;
  ms?: Record<string, number> | null;
}

/** What dictation may refer back to: a thread's last few chat messages, each cut to a length the recogniser can use. */
export function recentForDictation(messages: { messageType?: string; senderName: string; content: string }[]): { who: string; text: string }[] {
  return messages.filter((m) => (m.messageType ?? 'chat') === 'chat' && m.content?.trim()).slice(-4)
    .map((m) => ({ who: m.senderName, text: m.content.slice(0, 1200) }));
}
