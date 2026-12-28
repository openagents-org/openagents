import { describe, expect, it } from 'vitest';
import { glue, joinPieces } from './pieces';

/** Writes pieces out the way the dictation hook does, and gives the whole text. */
function dictated(pieces: string[], share = 0.4): string {
  let text = '', held = '';
  pieces.forEach((said) => {
    const j = joinPieces(held, said, share);
    text = glue(text, j.write); held = j.hold;
  });
  return glue(text, held);
}

describe('joinPieces', () => {
  it('joins inside the words both pieces heard, and takes the cut from the later piece', () => {
    // The first piece ends at a pause in the middle of "thirty-two"; the second heard it whole.
    expect(dictated(["Okay, let's limit to 30.", "let's limit to 32 GPUs and continue."]))
      .toBe("Okay, let's limit to 32 GPUs and continue.");
  });

  it('drops the full stop the earlier piece put at its cut', () => {
    expect(dictated(['We can keep the old nodes and we can.', 'and we can continue to use the CPU there.']))
      .toBe('We can keep the old nodes and we can continue to use the CPU there.');
  });

  it('keeps a full stop the later piece heard too', () => {
    expect(dictated(['First we fix the build. Then we ship it.', 'Then we ship it. After that we rest.']))
      .toBe('First we fix the build. Then we ship it. After that we rest.');
  });

  it('holds back only the later piece, so a third piece joins onto it', () => {
    const first = joinPieces('', 'one two three four five', 0);
    expect(first).toEqual({ write: '', hold: 'one two three four five' });
    const second = joinPieces(first.hold, 'four five, six seven eight', 0.4);
    expect(second).toEqual({ write: 'one two three four', hold: 'five, six seven eight' });
    expect(dictated(['one two three four five', 'four five, six seven eight', 'seven eight nine ten'])).toBe('one two three four five, six seven eight nine ten');
  });

  it('joins Chinese by character, without spaces', () => {
    expect(dictated(['我们先把构建修好然后。', '修好然后再发布到生产环境。'])).toBe('我们先把构建修好然后再发布到生产环境。');
  });

  it('ignores case and punctuation when looking for the shared words', () => {
    expect(dictated(['send it to the team. Tomorrow morning.', 'the team tomorrow morning, before nine.']))
      .toBe('send it to the team tomorrow morning, before nine.');
  });

  it('drops the repeated share of the later piece when the two hearings share no words', () => {
    // Four of ten words repeat; nothing matches, so the first four words go.
    expect(dictated(['alpha beta gamma delta.', 'x1 x2 x3 x4 five six seven eight nine ten'], 0.4))
      .toBe('alpha beta gamma delta. five six seven eight nine ten');
  });

  it('passes a piece through when the one before or after it had no speech', () => {
    expect(dictated(['', 'Hello there.'])).toBe('Hello there.');
    expect(dictated(['Hello there.', '', 'And more.'])).toBe('Hello there. And more.');
  });
});
