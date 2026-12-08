import { expect, it } from 'vitest';
import { GuestThreadError } from '@/lib/guest-thread-api';
import { applySelection, safetyOf, type SafetyFinding, type SafetyReport } from './jam-safety';

const finding = (over: Partial<SafetyFinding>): SafetyFinding => ({
  id: 'a', where: 'topic:0', label: 'Topic', kind: 'secret', type: 'API key', masked: 'sk-…123', blocking: true, overridable: true, ignored: false, ...over,
});
const report: SafetyReport = {
  checkers: [
    { id: 'guardrail', status: 'found', findings: [finding({ id: 'a' }), finding({ id: 'p', kind: 'personal', blocking: false, overridable: false, where: 'intro' })] },
    { id: 'google', status: 'found', findings: [finding({ id: 'g', overridable: false, where: 'file:notes.md' })] },
  ],
  blocked: true, unread: [{ where: 'file:logo.png', label: 'File logo.png' }],
};

it('narrows a report to what is selected, and an overruled finding stops blocking', () => {
  const all = applySelection(report, null, new Set());
  expect(all.blocked).toBe(true);
  // Without the file, only our own checker's finding blocks; marking it "not a secret" lifts that.
  const noFiles = applySelection(report, (where) => !where.startsWith('file:'), new Set());
  expect(noFiles.checkers[1]).toMatchObject({ status: 'passed', findings: [] });
  expect(noFiles.blocked).toBe(true);
  expect(noFiles.unread).toEqual([]);
  const overruled = applySelection(report, (where) => !where.startsWith('file:'), new Set(['a']));
  expect(overruled.blocked).toBe(false);
  expect(overruled.checkers[0].status).toBe('warning');
  expect(overruled.checkers[0].findings[0]).toMatchObject({ ignored: true, blocking: false });
  // A credential Google found is never overruled.
  expect(applySelection(report, null, new Set(['g'])).blocked).toBe(true);
});

it('keeps a checker that could not run as it is', () => {
  const down: SafetyReport = { checkers: [{ id: 'guardrail', status: 'error', findings: [] }, { id: 'google', status: 'not_configured', findings: [] }], blocked: false, unread: [] };
  expect(applySelection(down, null, new Set()).checkers.map((c) => c.status)).toEqual(['error', 'not_configured']);
});

it('reads the report off a refusal', () => {
  expect(safetyOf(new GuestThreadError('server', 'no', 409, { safety: report }))).toBe(report);
  expect(safetyOf(new GuestThreadError('server', 'no', 409, null))).toBeNull();
  expect(safetyOf(new Error('x'))).toBeNull();
});
