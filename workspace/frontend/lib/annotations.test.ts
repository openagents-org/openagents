import { describe, expect, it } from 'vitest';
import { annotationMessage, boxFrom, describeBox } from './annotations';

describe('annotations', () => {
  it('turns a drag in any direction into a box inside the frame', () => {
    const box = boxFrom({ x: 0.6, y: 0.5 }, { x: 0.2, y: 0.1 });
    expect(box.x).toBeCloseTo(0.2); expect(box.y).toBeCloseTo(0.1); expect(box.w).toBeCloseTo(0.4); expect(box.h).toBeCloseTo(0.4);
    const clamped = boxFrom({ x: 0.9, y: 0.9 }, { x: 1.4, y: 1.2 });
    expect(clamped.x + clamped.w).toBeLessThanOrEqual(1);
    expect(clamped.y + clamped.h).toBeLessThanOrEqual(1);
  });
  it('makes a click a small box around the point', () => {
    const box = boxFrom({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 });
    expect(box.w).toBeGreaterThan(0.1);
    expect(box.x).toBeLessThan(0.5);
    expect(box.x + box.w).toBeGreaterThan(0.5);
  });
  it('addresses the agent and numbers every note', () => {
    const text = annotationMessage({ agent: 'coder', title: 'Signup', url: 'https://x.trycloudflare.com/', withImages: true, annotations: [
      { id: 'a', box: { x: 0, y: 0, w: 0.1, h: 0.1 }, note: 'Make the button blue' },
      { id: 'b', box: { x: 0.5, y: 0.5, w: 0.1, h: 0.1 }, note: 'Typo in heading' },
    ] });
    expect(text).toBe('@coder Please fix these 2 issues in Signup (https://x.trycloudflare.com/):\n1. Make the button blue — see annotation-1.png\n2. Typo in heading — see annotation-2.png');
  });
  it('says where a note is when there is no screenshot', () => {
    expect(describeBox({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, 800, 600)).toBe('area at 10% from left, 20% from top, 30% wide, 40% tall of a 800×600 view');
    const text = annotationMessage({ title: 'Demo', annotations: [{ id: 'a', box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, note: 'Bigger' }], withImages: false });
    expect(text).toBe('Please fix this issue in Demo:\n1. Bigger — area at 10% from left, 20% from top, 30% wide, 40% tall');
  });
});
