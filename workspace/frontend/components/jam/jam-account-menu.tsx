'use client';

import type { ReactNode } from 'react';
import { Coins, LayoutGrid, LogOut, Monitor, Moon, Music2, Plus, Sun } from 'lucide-react';
import { appHref } from '@/lib/jam-host';
import { useTheme } from 'next-themes';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuPortal,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { LanguageMenuSub } from '@/components/layout/language-menu';
import { useT } from '@/lib/i18n';

/** The signed-in account behind the person looking at a jam. */
export interface JamAccount { name: string; email: string; photoURL?: string | null }

/** What the person has left for cloud copies, already formatted: the total, its two parts, and where to add more. */
export interface JamAccountCredits {
  amount: string; trial?: string; paid?: string; topUpUrl?: string | null;
  /** `free`: this account isn't charged, so there is no figure. */
  level?: 'ok' | 'low' | 'empty' | 'verify' | 'free';
}

const THEMES = [
  { value: 'system', labelKey: 'theme.system', icon: Monitor },
  { value: 'light', labelKey: 'theme.light', icon: Sun },
  { value: 'dark', labelKey: 'theme.dark', icon: Moon },
] as const;

/**
 * The menu behind a person's row at the foot of a jam's sidebar: their other jams and
 * workspaces, what they have left for cloud copies, language and theme, and signing out.
 * `children` is the row itself (avatar, name, role), which opens the menu.
 */
export function JamAccountMenu({ account, credits, ownerNote, onSignOut, children }: {
  account: JamAccount;
  credits?: JamAccountCredits | null;
  /** The owner page stays open after signing out (the owner link opens it): say what changes. */
  ownerNote?: boolean;
  onSignOut?: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const { theme, setTheme } = useTheme();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-64" data-jam-account-menu="">
        <DropdownMenuLabel className="grid gap-0.5 font-normal">
          <span className="truncate font-medium">{account.name}</span>
          <span className="truncate text-xs text-muted-foreground" data-jam-account-email="">{account.email}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem asChild><a href={appHref('/jams')} data-jam-account-jams=""><Music2 />{t('jams.myJams')}</a></DropdownMenuItem>
          <DropdownMenuItem asChild><a href={appHref('/')} data-jam-account-workspaces=""><LayoutGrid />{t('jamAccount.myWorkspaces')}</a></DropdownMenuItem>
        </DropdownMenuGroup>
        {credits && <>
          <DropdownMenuSeparator />
          <div className="grid gap-0.5 px-2 py-1.5 text-sm" data-jam-account-credits="">
            <span className="flex items-center gap-2 font-medium"><Coins className="size-4 text-muted-foreground" />
              {credits.level === 'free' ? t('jamAccount.notChargedLong') : t('jamAccount.credits', { amount: credits.amount })}</span>
            {credits.trial !== undefined && credits.paid !== undefined && (
              <span className="pl-6 text-xs text-muted-foreground" data-jam-account-credits-split="">{t('jamAccount.creditsSplit', { trial: credits.trial, paid: credits.paid })}</span>
            )}
            {credits.level === 'verify' && <span className="pl-6 text-xs text-amber-600">{t('jamAccount.verifyHint')}</span>}
          </div>
          {credits.topUpUrl && (
            <DropdownMenuItem asChild>
              <a href={credits.topUpUrl} target="_blank" rel="noopener noreferrer" data-jam-account-add-credits=""><Plus />{t('jamAccount.addCredits')}</a>
            </DropdownMenuItem>
          )}
        </>}
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <LanguageMenuSub />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger><Sun />{t('theme.label')}</DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={theme ?? 'system'} onValueChange={setTheme}>
                  {THEMES.map(({ value, labelKey, icon: Icon }) => (
                    <DropdownMenuRadioItem key={value} value={value}><Icon />{t(labelKey)}</DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
        </DropdownMenuGroup>
        {onSignOut && <>
          <DropdownMenuSeparator />
          {ownerNote && <p className="px-2 py-1 text-xs text-muted-foreground">{t('jamAccount.ownerSignOutNote')}</p>}
          <DropdownMenuItem onClick={onSignOut} variant="destructive" data-jam-account-sign-out=""><LogOut />{t('userMenu.signOut')}</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
