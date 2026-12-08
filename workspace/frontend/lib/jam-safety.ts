// The safety checks on what a jam is about to share (backend: services/jam_safety).
import { GuestThreadError } from '@/lib/guest-thread-api';

export type SafetyStatus = 'passed' | 'found' | 'warning' | 'error' | 'not_configured' | 'pending';

export interface SafetyFinding {
  id: string;
  /** Which part it is in: "title", "intro", "topic:0", "excerpt:2", "knowledge", "file:<name>", "skill:<name>", "message:<id>". */
  where: string;
  label: string;
  kind: 'secret' | 'personal';
  type: string;
  /** The value with its middle hidden; the value itself never leaves the server. */
  masked: string;
  blocking: boolean;
  /** Our own checker's judgement, which the owner may overrule ("not a secret"). */
  overridable: boolean;
  ignored: boolean;
}

export interface SafetyChecker { id: 'guardrail' | 'google'; status: SafetyStatus; findings: SafetyFinding[] }

export interface SafetyReport {
  checkers: SafetyChecker[];
  blocked: boolean;
  /** Parts the checkers can't read (images, PDFs, large files). */
  unread: { where: string; label: string }[];
}

/** The report a refusal carries (Create jam or Publish answered 409), or null. */
export function safetyOf(error: unknown): SafetyReport | null {
  const data = error instanceof GuestThreadError ? (error.data as { safety?: SafetyReport } | null) : null;
  return data?.safety && Array.isArray(data.safety.checkers) ? data.safety : null;
}

/**
 * The report as it applies to what is selected now: findings outside the selection are left out,
 * and one the owner marked "not a secret" no longer blocks. `includes` null keeps every part.
 */
export function applySelection(report: SafetyReport, includes: ((where: string) => boolean) | null, ignored: ReadonlySet<string>): SafetyReport {
  const checkers = report.checkers.map((checker) => {
    const findings = checker.findings
      .filter((f) => !includes || includes(f.where))
      .map((f) => (f.overridable && ignored.has(f.id) ? { ...f, ignored: true, blocking: false } : f));
    const secret = findings.some((f) => f.kind === 'secret' && !f.ignored);
    const status: SafetyStatus = checker.status === 'found' || checker.status === 'warning' || checker.status === 'passed'
      ? (secret ? 'found' : findings.length ? 'warning' : 'passed')
      : checker.status;
    return { ...checker, findings, status };
  });
  return {
    checkers,
    blocked: checkers.some((c) => c.findings.some((f) => f.blocking)),
    unread: report.unread.filter((u) => !includes || includes(u.where)),
  };
}
