'use client';

import { useEffect } from 'react';

/** Has this browser's user picked a theme (light, dark or "system") in the app? */
function themeChosen(): boolean {
  try { return !!localStorage.getItem('theme'); } catch { return false; }
}

// Runs before the first paint, so a dark system doesn't flash dark.
const SCRIPT = "try{if(!localStorage.getItem('theme')){var r=document.documentElement;r.classList.remove('dark');r.classList.add('light');r.style.colorScheme='light'}}catch(e){}";

/**
 * Jam pages are light unless the person chose a theme themselves (the account menu's Theme, or the
 * workspace's setting): a dark system alone doesn't make a jam dark. Their choice is left as it is.
 */
export function JamLightDefault() {
  useEffect(() => {
    if (themeChosen()) return;
    const root = document.documentElement;
    const wasDark = root.classList.contains('dark');
    let observer: MutationObserver | null = null;
    const apply = () => {
      // They picked a theme while the page was open: it's theirs from here on.
      if (themeChosen()) { observer?.disconnect(); observer = null; return; }
      if (root.classList.contains('dark')) root.classList.remove('dark');
      if (!root.classList.contains('light')) root.classList.add('light');
      if (root.style.colorScheme !== 'light') root.style.colorScheme = 'light';
    };
    apply();
    observer = new MutationObserver(apply);
    observer.observe(root, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => {
      if (!observer) return;
      observer.disconnect();
      if (wasDark) { root.classList.remove('light'); root.classList.add('dark'); root.style.colorScheme = 'dark'; }
    };
  }, []);
  return <script dangerouslySetInnerHTML={{ __html: SCRIPT }} />;
}
