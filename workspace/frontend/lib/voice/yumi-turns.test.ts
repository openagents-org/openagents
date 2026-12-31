import { describe, expect, it } from 'vitest';
import { BACKCHANNEL, BARE_STOP, heardOwnWords, looksDone, nextPiece, notHers, stripOwn, wav16k } from './yumi-turns';

describe('looksDone', () => {
  it('takes a whole sentence as finished', () => {
    expect(looksDone('How is the training going?')).toBe(true);
    expect(looksDone('现在有什么需要我处理的？')).toBe(true);
  });
  it('waits when the sentence trails off', () => {
    expect(looksDone('Tell ccbot to')).toBe(false);
    expect(looksDone('I want to, um')).toBe(false);
    expect(looksDone('帮我跟他说')).toBe(false);
    expect(looksDone('   ')).toBe(false);
  });
});

describe('listening noises and bare stops', () => {
  it('knows a listening noise from a request', () => {
    expect(BACKCHANNEL.test('Yeah, okay.')).toBe(true);
    expect(BACKCHANNEL.test('嗯嗯，好的')).toBe(true);
    expect(BACKCHANNEL.test('Yeah, open the billing thread')).toBe(false);
  });
  it('knows a bare stop', () => {
    expect(BARE_STOP.test('Stop.')).toBe(true);
    expect(BARE_STOP.test('等一下')).toBe(true);
    expect(BARE_STOP.test('Stop the billing agent')).toBe(false);
  });
});

describe("Yumi's own voice heard back", () => {
  const hers = 'The billing fix in ACENTA dev is ready and the agent asks whether to merge now. Accuracy is at 88.7 percent.';
  it('recognises her words, also mangled and with numbers written out', () => {
    expect(heardOwnWords('the billing fix is ready', hers)).toBe(true);
    expect(heardOwnWords('accuracy is at eighty-eight point seven percent', hers)).toBe(true);
    expect(heardOwnWords('In Accent Adent is ready and the agent asks whether', hers)).toBe(true);
  });
  it("does not take the person's words for hers", () => {
    expect(heardOwnWords('no wait for the load test first', hers)).toBe(false);
    expect(notHers('no wait for the load test first', hers)).toEqual({ n: 6, of: 7 });
  });
  it('drops her leading sentence from a transcript that goes on with the person', () => {
    expect(stripOwn('The billing fix is ready. No, wait for the load test.', hers)).toBe('No, wait for the load test.');
    expect(stripOwn('No, wait for the load test.', hers)).toBe('No, wait for the load test.');
  });
});

describe('nextPiece', () => {
  it('lets the first piece end at a comma', () => {
    expect(nextPiece('Three things are waiting on you, and the first is', true)).toBe('Three things are waiting on you,');
  });
  it('speaks a short opener together with what follows', () => {
    expect(nextPiece('Sure. ', true)).toBe('');
    expect(nextPiece('Sure. I am sending that to the ACENTA thread. Then', true)).toBe('Sure. I am sending that to the ACENTA thread.');
  });
  it('cuts later pieces at the end of a sentence only', () => {
    expect(nextPiece('the billing fix is ready, and the agent', false)).toBe('');
    expect(nextPiece('The billing fix is ready to merge. The load', false)).toBe('The billing fix is ready to merge.');
  });
  it('cuts Chinese at its own punctuation', () => {
    expect(nextPiece('有三件事在等你。第一件', false)).toBe('有三件事在等你。');
  });
});

describe('wav16k', () => {
  it('writes a 16 kHz mono file of the right length', async () => {
    const blob = wav16k([new Float32Array(24000).fill(0.5), new Float32Array(24000).fill(-0.5)], 48000);
    const data = new DataView(await blob.arrayBuffer());
    expect(blob.type).toBe('audio/wav');
    expect(data.getUint32(24, true)).toBe(16000);
    expect(data.getUint16(22, true)).toBe(1);
    expect(data.getUint32(40, true)).toBe(16000 * 2);          // one second of 16-bit samples
    expect(data.getInt16(44, true)).toBeGreaterThan(16000);
    expect(data.getInt16(44 + 15999 * 2, true)).toBeLessThan(-16000);
  });
});
