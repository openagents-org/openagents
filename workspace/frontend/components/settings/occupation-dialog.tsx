'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useT } from '@/lib/i18n';
import { OCCUPATIONS, type useOccupation } from '@/lib/occupation';

/** "What do you do?": asked once per account, and opened again to change the answer. */
export function OccupationDialog({ open, onClose, current, onSkip }: {
  open: boolean;
  onClose: () => void;
  current: ReturnType<typeof useOccupation>;
  /** The first time it is asked: leaving it unanswered is remembered too. */
  onSkip?: () => void;
}) {
  const t = useT();
  const [typing, setTyping] = useState(false);
  const [other, setOther] = useState('');
  const [saving, setSaving] = useState(false);

  const close = () => { setTyping(false); onClose(); };
  const save = async (id: string, words = '') => {
    setSaving(true);
    try {
      await current.save(id, words);
      close();
    } catch {
      toast.error(t('settings.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) { onSkip?.(); close(); } }}>
      {/* No option is focused as it opens, which would look like a choice made
          for them, and a stray click beside it is not an answer. */}
      <DialogContent className="sm:max-w-md" onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
        onInteractOutside={(event) => { if (onSkip) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{t('occupation.question')}</DialogTitle>
          <DialogDescription>{t('occupation.hint')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-2">
          {OCCUPATIONS.map(({ id, label, icon: Icon }) => {
            const picked = typing ? id === 'other' : id === current.occupation.id;
            return (
              <Button key={id} variant={picked ? 'secondary' : 'outline'} aria-pressed={picked} disabled={saving} className="h-10 justify-start"
                onClick={() => {
                  if (id !== 'other') { void save(id); return; }
                  setOther(current.other);
                  setTyping(true);
                }}>
                <Icon data-icon="inline-start" />{t(label)}
              </Button>
            );
          })}
          {typing && (
            <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void save('other', other.trim()); }}>
              <Input autoFocus value={other} maxLength={60} disabled={saving} aria-label={t('occupation.otherHint')}
                placeholder={t('occupation.otherHint')} onChange={(event) => setOther(event.target.value)} />
              <Button type="submit" disabled={saving}>{t('common.save')}</Button>
            </form>
          )}
        </DialogBody>
        {onSkip && (
          <DialogFooter>
            <Button variant="ghost" disabled={saving} onClick={() => { onSkip(); close(); }}>{t('occupation.skip')}</Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
