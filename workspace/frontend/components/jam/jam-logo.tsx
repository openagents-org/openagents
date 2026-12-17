import { cn } from '@/lib/utils';

/** Icons for the Jam pages' browser tab and home-screen shortcut (Next `metadata.icons`). */
export const JAM_ICONS = {
  icon: [
    { url: '/jam-favicon-16x16.png', sizes: '16x16', type: 'image/png' },
    { url: '/jam-favicon-32x32.png', sizes: '32x32', type: 'image/png' },
  ],
  apple: '/jam-apple-touch-icon.png',
};

/**
 * The Jam mark: three segments of the OpenAgents ring with an amber dot seated in the gap, someone
 * joining the circle. No tile behind it, so dark mode has its own lighter file. Plain <img>, not
 * next/image, so it also loads where the page is shown on the Jam host.
 */
export function JamMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <span className={cn('inline-flex shrink-0', className)} style={{ width: size, height: size }} data-jam-mark="">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/jam-logo-icon.png" alt="" width={size} height={size} className="size-full object-contain dark:hidden" />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/jam-logo-icon-dark.png" alt="" width={size} height={size} className="hidden size-full object-contain dark:block" />
    </span>
  );
}

/** The product's name as people say it: the mark, then "Jam". (Read out as "OpenAgents Jam".) */
export function JamLogo({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-2', className)} role="img" aria-label="OpenAgents Jam" data-jam-logo="">
      <JamMark size={size} />
      <span aria-hidden="true" className="text-[19px] leading-none font-bold tracking-[-0.03em] text-foreground">Jam</span>
    </span>
  );
}
