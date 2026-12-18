/**
 * Long pastes go in as a file, the way chat apps generally handle them: a whole
 * document in the composer is measured, sent, stored and rendered as one chat
 * message, which is slow everywhere it shows up. As a queued file it is one
 * chip in the composer, and the agent reads it the same way.
 */
export const LONG_PASTE_CHARS = 8000;

/** The file a long paste becomes. Markdown, because that is how the message would have rendered. */
export function pastedTextAsFile(text: string, now = new Date()): File {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return new File([text], `pasted-text-${stamp}.md`, { type: 'text/markdown' });
}

/**
 * Queues a long plain-text paste as a file instead of letting it into the
 * composer. Returns whether it did; shorter pastes are left to the browser.
 */
export function pasteLongTextAsFile(e: React.ClipboardEvent, addFiles: (files: File[]) => void): boolean {
  const text = e.clipboardData?.getData('text/plain') ?? '';
  if (text.length <= LONG_PASTE_CHARS) return false;
  e.preventDefault();
  addFiles([pastedTextAsFile(text)]);
  return true;
}
