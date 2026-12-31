'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Briefcase, ChartColumn, CodeXml, Ellipsis, FlaskConical, GraduationCap, Paintbrush, Sparkles, type LucideIcon,
} from 'lucide-react';
import { getAccountProfile, updateAccountProfile, type AccountProfile } from './account-api';
import type { MessageKey } from './i18n';
import { useOpenAgentsAuth } from './openagents-auth-context';

interface Occupation { id: string; label: MessageKey; starters: MessageKey; icon: LucideIcon }

/** What a person can answer. The ids are the backend's (`OCCUPATIONS` in `account.py`). */
export const OCCUPATIONS: Occupation[] = [
  { id: 'student', label: 'occupation.student', starters: 'occupation.starters.student', icon: GraduationCap },
  { id: 'developer', label: 'occupation.developer', starters: 'occupation.starters.developer', icon: CodeXml },
  { id: 'product_design', label: 'occupation.productDesign', starters: 'occupation.starters.productDesign', icon: Paintbrush },
  { id: 'marketing_sales', label: 'occupation.marketingSales', starters: 'occupation.starters.marketingSales', icon: ChartColumn },
  { id: 'education_research', label: 'occupation.educationResearch', starters: 'occupation.starters.educationResearch', icon: FlaskConical },
  { id: 'founder_freelance', label: 'occupation.founderFreelance', starters: 'occupation.starters.founderFreelance', icon: Briefcase },
  { id: 'other', label: 'occupation.somethingElse', starters: 'occupation.starters.general', icon: Ellipsis },
];
/** Nobody's occupation is assumed: skipped, or not asked yet. */
const GENERAL: Occupation = { id: 'skipped', label: 'occupation.general', starters: 'occupation.starters.general', icon: Sparkles };

const CHANGED = 'workspace-profile-updated';

/** What the signed-in person does, kept on their account. */
export function useOccupation() {
  const { idToken } = useOpenAgentsAuth();
  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    if (!idToken) { setProfile(null); setSettled(false); return; }
    let cancelled = false;
    const load = () => getAccountProfile(idToken)
      .then((next) => { if (!cancelled) setProfile(next); })
      .catch(() => { /* offline: asked another time */ })
      .finally(() => { if (!cancelled) setSettled(true); });
    void load();
    window.addEventListener(CHANGED, load);
    return () => { cancelled = true; window.removeEventListener(CHANGED, load); };
  }, [idToken]);

  const save = useCallback(async (id: string, other = '') => {
    if (!idToken) return;
    setProfile(await updateAccountProfile(idToken, { occupation: id, occupationOther: other }));
    window.dispatchEvent(new Event(CHANGED));
  }, [idToken]);

  const known = OCCUPATIONS.find((item) => item.id === profile?.occupation);
  return {
    occupation: known ?? GENERAL,
    /** They told us, rather than skipping or not being asked. */
    chosen: Boolean(known),
    /** Their own words, for "other". */
    other: profile?.occupationOther ?? '',
    /** Never answered. A server without the question sends no field, and asks nobody. */
    unanswered: profile?.occupation === null,
    /** Whether that is still being found out. */
    checking: Boolean(idToken) && !settled,
    save,
  };
}
