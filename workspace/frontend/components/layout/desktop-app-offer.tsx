'use client';

import { useEffect, useState } from 'react';
import { Download, EyeOff, MonitorDown } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SidebarMenuButton, SidebarMenuItem } from '@/components/ui/sidebar';
import { isMobileDevice } from '@/hooks/use-mobile-device';
import { desktopDownloads } from '@/lib/desktop-downloads';
import { isLauncherView } from '@/lib/desktop-handoff';
import { desktopHost } from '@/lib/desktop-host';
import { useT } from '@/lib/i18n';

export const DESKTOP_APP_OFFER_DISMISSED_KEY = 'oa:desktop-app-offer-dismissed';

/**
 * Whether to offer the desktop app: only in a desktop browser — not inside the
 * app itself, and not on a phone or tablet, which cannot install it — and only
 * until the person dismisses it.
 */
export function shouldOfferDesktopApp({ inDesktopApp, mobile, dismissed }: {
  inDesktopApp: boolean;
  mobile: boolean;
  dismissed: boolean;
}): boolean {
  return !inDesktopApp && !mobile && !dismissed;
}

/**
 * One sidebar row above Search pointing web visitors to the desktop app. It
 * opens a menu of the installers, whose last item hides it for good in this
 * browser. No hover action on the row: it would reserve room and cut the label.
 * Collapsed, it shrinks to its icon like the rows around it.
 */
export function DesktopAppOffer({ iconOnly = false }: { iconOnly?: boolean }) {
  const t = useT();
  // Decided after mount: the server render cannot see the host bridge, the
  // user agent or local storage.
  const [show, setShow] = useState(false);

  useEffect(() => {
    let dismissed = false;
    try { dismissed = localStorage.getItem(DESKTOP_APP_OFFER_DISMISSED_KEY) === '1'; } catch {}
    setShow(shouldOfferDesktopApp({
      inDesktopApp: !!desktopHost() || isLauncherView(),
      mobile: isMobileDevice(),
      dismissed,
    }));
  }, []);

  if (!show) return null;

  const dismiss = () => {
    setShow(false);
    try { localStorage.setItem(DESKTOP_APP_OFFER_DISMISSED_KEY, '1'); } catch {}
  };
  const label = t('nav.getDesktopApp');

  return (
    <SidebarMenuItem data-testid="desktop-app-offer">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <SidebarMenuButton
            aria-label={label}
            tooltip={{ children: label, hidden: !iconOnly }}
            className={iconOnly ? 'justify-center!' : 'text-muted-foreground'}
          >
            <MonitorDown />
            {!iconOnly && <span className="truncate">{label}</span>}
          </SidebarMenuButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="end" className="min-w-48">
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{t('nav.getDesktopAppHint')}</DropdownMenuLabel>
          {desktopDownloads(t).map((d) => (
            <DropdownMenuItem key={d.href} asChild>
              <a href={d.href} target="_blank" rel="noopener noreferrer">
                <Download />{d.os}
              </a>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={dismiss}>
            <EyeOff />{t('nav.dismissDesktopApp')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}
