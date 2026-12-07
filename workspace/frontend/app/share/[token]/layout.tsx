import type { Metadata } from 'next';

// A public snapshot of a conversation. Its token is in this page's URL: no link
// in the messages may receive it as a Referer, and search engines that find
// the link must not index the conversation.
export const metadata: Metadata = { referrer: 'no-referrer', robots: { index: false, follow: false } };

export default function SharedSnapshotLayout({ children }: { children: React.ReactNode }) {
  return children;
}
