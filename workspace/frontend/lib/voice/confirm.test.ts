import { describe, expect, it } from 'vitest';
import { spokenAnswer } from './confirm';

describe('spokenAnswer', () => {
  it('takes short agreement as yes, in English and Chinese', () => {
    for (const said of ['Send it.', 'yes', 'Yes, send it!', 'OK', 'go ahead', 'Confirm.', '发送', '确认。', '好的', '可以']) expect(spokenAnswer(said)).toBe('yes');
  });
  it('takes short refusal as no', () => {
    for (const said of ['Cancel.', 'no', "Don't send it", 'never mind', '取消', '不要发', '算了。']) expect(spokenAnswer(said)).toBe('no');
  });
  it('leaves everything else to be understood as a command', () => {
    for (const said of ['', '…', 'open three', 'send it to the design thread', 'yes please look at the logs', '好的我们明天再看', 'OA Dev 2, OA mkt video']) expect(spokenAnswer(said)).toBeNull();
  });
});
