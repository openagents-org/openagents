/**
 * An unsaved draft open somewhere a click elsewhere would unmount it — the
 * Markdown editor in the artifact panel. The editor holds a guard while it
 * has unsaved edits; whatever is about to take it off screen asks first.
 *
 * Framework-free so it can be unit-tested (see unsaved-draft.test.ts).
 */
type ConfirmDiscard = () => boolean;

const guards = new Set<ConfirmDiscard>();

/** Hold a draft until the returned release is called. `confirmDiscard` asks the person and says whether it may go. */
export function holdUnsavedDraft(confirmDiscard: ConfirmDiscard): () => void {
  guards.add(confirmDiscard);
  return () => { guards.delete(confirmDiscard); };
}

export function hasUnsavedDraft(): boolean {
  return guards.size > 0;
}

/** Whether what is open may be left: nothing unsaved, or the person agreed to discard it. */
export function mayDiscardDraft(): boolean {
  for (const confirmDiscard of guards) {
    if (!confirmDiscard()) return false;
  }
  return true;
}
