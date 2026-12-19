import { describe, expect, it } from 'vitest';
import { readInThread, spokenLength } from './interpret';

describe('spokenLength', () => {
  it('counts words, and Chinese by the character', () => {
    expect(spokenLength("Don't send it yet.")).toBe(4);
    expect(spokenLength('打开 FD arch')).toBe(4);
    expect(spokenLength('…')).toBe(0);
  });
});

describe('readInThread', () => {
  it('sends, clears and undoes only on the bare order', () => {
    expect(readInThread({ action: 'none' }, 'Send it.')).toEqual({ kind: 'send' });
    expect(readInThread({ action: 'dictate', text: '发送' }, '发送。')).toEqual({ kind: 'send' });
    expect(readInThread({ action: 'none' }, 'Clear the draft')).toEqual({ kind: 'clear' });
    expect(readInThread({ action: 'none' }, 'scratch that')).toEqual({ kind: 'undo' });
  });

  it('never sends or clears because the server read a sentence that way', () => {
    expect(readInThread({ action: 'send' }, 'Please send it to the design team tomorrow.'))
      .toEqual({ kind: 'text', text: 'Please send it to the design team tomorrow.' });
    expect(readInThread({ action: 'send' }, 'type hello')).toEqual({ kind: 'text', text: 'type hello' });
    expect(readInThread({ action: 'cancel' }, 'This should never be sent.')).toEqual({ kind: 'text', text: 'This should never be sent.' });
    expect(readInThread({ action: 'reply', target: 't1', text: 'go ahead' }, 'Go ahead.')).toEqual({ kind: 'text', text: 'Go ahead.' });
    expect(readInThread({ action: 'new_thread', agents: ['ccbot'] }, 'New thread with ccbot')).toEqual({ kind: 'text', text: 'New thread with ccbot' });
  });

  it('takes a short order from the server, and a long phrase as text', () => {
    const open = { action: 'open_thread', target: 't3' };
    expect(readInThread(open, 'Open FD arch.')).toEqual({ kind: 'command', action: open });
    expect(readInThread(open, 'Could you open the FD arch thread and check what the reviewer said about it'))
      .toMatchObject({ kind: 'text' });
    expect(readInThread({ action: 'scroll', direction: 'down' }, '往下滚')).toMatchObject({ kind: 'command' });
  });

  it('drops a lead-in the server removed, but not text it changed', () => {
    expect(readInThread({ action: 'dictate', text: 'the tests pass now' }, 'Type the tests pass now.')).toEqual({ kind: 'text', text: 'the tests pass now' });
    expect(readInThread({ action: 'dictate', text: 'the test passed' }, 'The tests pass now.')).toEqual({ kind: 'text', text: 'The tests pass now.' });
    expect(readInThread({ action: 'none' }, 'Sounds good.')).toEqual({ kind: 'text', text: 'Sounds good.' });
  });
});
