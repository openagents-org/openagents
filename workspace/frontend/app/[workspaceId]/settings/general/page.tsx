'use client';

import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { WorkspaceLogo } from '@/components/layout/workspace-logo';
import { LOGO_ACCEPT, LogoError, shrinkLogo } from '@/lib/workspace-logo';
import { Switch } from '@/components/ui/switch';
import { useAdminSettings, canAdminister } from '@/components/settings/admin-context';
import { ReadOnlyBanner, SectionHeader } from '@/components/settings/section-chrome';
import { SettingsCard, SettingsRow } from '@/components/settings/settings-card';
import { SaveButton } from '@/components/settings/save-button';
import { CopyInput } from '@/components/settings/copy-input';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { shareOrigin } from '@/lib/share-origin';

type Part = 'name' | 'services' | 'logo';

export default function GeneralSettingsPage() {
  const { workspace, me, refreshWorkspace } = useAdminSettings();
  const t = useT();
  const editable = canAdminister(me);

  const [name, setName] = useState(workspace.name);
  const [servicesEnabled, setServicesEnabled] = useState(workspace.settings?.services_enabled === true);
  const [saving, setSaving] = useState<Part | null>(null);

  // Deliberately without any ?token= — links we surface for sharing must
  // never carry the workspace machine token (use invite links instead).
  const workspaceUrl = typeof window !== 'undefined'
    ? `${shareOrigin()}/${workspace.slug}`
    : '';

  const nameDirty = name.trim() !== workspace.name;
  const servicesDirty = servicesEnabled !== (workspace.settings?.services_enabled === true);

  // Each card saves only its own part, so an unsaved edit in another card is
  // never sent along with it.
  const save = async (part: Part) => {
    if (part === 'name' && !name.trim()) return;
    setSaving(part);
    try {
      await workspaceApi.updateWorkspace(
        part === 'name'
          ? { name: name.trim() }
          : { settings: { services_enabled: servicesEnabled } },
      );
      await refreshWorkspace();
      toast.success(t('settings.saved'));
    } catch {
      toast.error(t('settings.saveFailed'));
    } finally {
      setSaving(null);
    }
  };

  const logoInput = useRef<HTMLInputElement>(null);
  const hasLogo = typeof workspace.settings?.logo === 'string';

  // The logo saves as soon as a picture is picked: there is nothing else to confirm.
  const changeLogo = async (file: File | null) => {
    setSaving('logo');
    try {
      if (file) await workspaceApi.setWorkspaceLogo(await shrinkLogo(file));
      else await workspaceApi.removeWorkspaceLogo();
      await refreshWorkspace();
      toast.success(t('settings.saved'));
    } catch (error) {
      toast.error(error instanceof LogoError
        ? t(error.reason === 'size' ? 'admin.workspaceLogoTooLarge' : 'admin.workspaceLogoNotPicture')
        : t('settings.saveFailed'));
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader title={t('admin.generalTitle')} description={t('admin.generalDescription')} />
      {!editable && <ReadOnlyBanner />}

      <SettingsCard
        title={t('settings.workspaceName')}
        description={t('admin.workspaceNameHint')}
        footer={editable && (
          <SaveButton dirty={nameDirty} saving={saving === 'name'} disabled={!name.trim()} onClick={() => save('name')} />
        )}
      >
        <Input
          aria-label={t('settings.workspaceName')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && nameDirty && name.trim()) void save('name'); }}
          placeholder={t('settings.workspaceNamePlaceholder')}
          disabled={!editable}
          className="max-w-sm"
        />
      </SettingsCard>

      <SettingsCard title={t('admin.workspaceLogoTitle')} description={t('admin.workspaceLogoHint')}>
        <div className="flex items-center gap-4">
          <span className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border bg-background p-2" data-workspace-logo-preview>
            <WorkspaceLogo workspace={workspace} size={48} />
          </span>
          {editable && (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={logoInput}
                  type="file"
                  accept={LOGO_ACCEPT}
                  className="hidden"
                  data-workspace-logo-input
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void changeLogo(file);
                  }}
                />
                <Button variant="outline" size="sm" disabled={saving === 'logo'} onClick={() => logoInput.current?.click()}>
                  {hasLogo ? t('admin.workspaceLogoChange') : t('admin.workspaceLogoUpload')}
                </Button>
                {hasLogo && (
                  <Button variant="ghost" size="sm" disabled={saving === 'logo'} onClick={() => void changeLogo(null)} data-workspace-logo-remove>
                    {t('admin.workspaceLogoRemove')}
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">{t('admin.workspaceLogoFormats')}</p>
            </div>
          )}
        </div>
      </SettingsCard>

      <SettingsCard title={t('admin.workspaceLinksTitle')} description={t('admin.workspaceLinksHint')}>
        <SettingsRow label={t('settings.workspaceUrl')} htmlFor="general-workspace-url">
          <CopyInput id="general-workspace-url" value={workspaceUrl} />
        </SettingsRow>
        <SettingsRow label={t('settings.workspaceId')} htmlFor="general-workspace-id">
          <CopyInput id="general-workspace-id" value={workspace.slug} />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard
        title={t('settings.services')}
        description={t('settings.servicesHint')}
        footer={editable && (
          <SaveButton dirty={servicesDirty} saving={saving === 'services'} onClick={() => save('services')} />
        )}
      >
        <SettingsRow label={t('settings.enableServices')} htmlFor="general-services-enabled">
          <Switch id="general-services-enabled" checked={servicesEnabled} onCheckedChange={setServicesEnabled} disabled={!editable} />
        </SettingsRow>
      </SettingsCard>
    </div>
  );
}
