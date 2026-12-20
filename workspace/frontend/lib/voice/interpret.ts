import type { VoiceAction } from './types';

/**
 * How one spoken phrase is read while a thread is open. Dictating a message is
 * the main use, so a phrase is text for the message box unless it is plainly an
 * order: a short phrase that is nothing but the order. Sending and clearing are
 * matched word for word here, so no sentence can send or wipe a draft by being
 * misread; other orders (open, close, scroll, stop, search) are taken from the
 * speech server, and only for a short phrase.
 */
export type ThreadReading =
  | { kind: 'text'; text: string }
  | { kind: 'send' | 'clear' | 'undo' }
  | { kind: 'command'; action: VoiceAction };

const ORDERS: Record<'send' | 'clear' | 'undo', string[]> = {
  send: ['send', 'send it', 'send that', 'send this', 'send message', 'send the message', 'send it now', '发送', '发', '发吧', '发出去', '发送吧', '发送消息'],
  clear: ['cancel', 'clear', 'clear it', 'clear draft', 'clear the draft', 'delete draft', 'delete the draft', 'start over', '取消', '清空', '清空草稿', '删掉草稿', '删除草稿', '重来'],
  undo: ['undo', 'undo that', 'scratch that', 'delete that', '撤销', '撤回', '删掉刚才的', '删掉上一句'],
};
/** What the speech server may decide while a thread is open. Never anything that sends or deletes. */
const COMMANDS = new Set(['open_thread', 'close_thread', 'scroll', 'stop_agent', 'search']);
/** Longer than this, a phrase is a sentence, not an order. Counted in words, or characters for Chinese. */
export const LONGEST_ORDER = 8;

const plain = (said: string) => said.toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Words, with each Chinese, Japanese or Korean character counted as one. */
export function spokenLength(said: string): number {
  return (said.match(/[぀-ヿ㐀-鿿가-힯]|[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) || []).length;
}

export function readInThread(action: VoiceAction, transcript: string): ThreadReading {
  const words = plain(transcript);
  for (const kind of ['send', 'clear', 'undo'] as const) if (ORDERS[kind].includes(words)) return { kind };
  if (COMMANDS.has(action.action) && spokenLength(transcript) <= LONGEST_ORDER) return { kind: 'command', action };
  // The server may hand back the text without a lead-in such as "type"; anything else it changed is not trusted.
  const offered = action.action === 'dictate' ? (action.text || '').trim() : '';
  const text = offered && plain(transcript).includes(plain(offered)) ? offered : transcript.trim();
  return { kind: 'text', text };
}
