'use client';

import { useState } from 'react';
import { CheckCircle2, PlugZap } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import type { AgentSetupApi } from './agent-setup-types';
import { encryptAgentCredentials } from './encrypt-agent-credentials';

type Model = { id: string; label?: string };

/**
 * Ask the device what a typed endpoint serves. The key is sealed for the
 * device (as for create_agent), which makes the request and reports only the
 * model list back.
 */
export async function listTypedEndpointModels(api: AgentSetupApi, nodeId: string, args: { type: string; baseUrl: string; apiKey: string }, unavailable: string): Promise<Model[]> {
  const sealed = await encryptAgentCredentials(api, nodeId, 'list_models', args, unavailable);
  const { commandId } = await api.enqueueNodeCommand(nodeId, 'list_models', sealed);
  if (!commandId) throw new Error(unavailable);
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const command = (await api.listNodeCommands(nodeId)).find((c) => c.commandId === commandId);
    if (command?.status === 'done' && command.result?.ok !== false) {
      return ((command.result?.data as { models?: Model[] } | undefined)?.models) || [];
    }
    if (command?.status === 'error' || command?.result?.ok === false) {
      throw new Error(command.result?.message || unavailable);
    }
  }
  throw new Error(unavailable);
}

/**
 * Test a key (on a custom endpoint, or the agent's default provider) and pick
 * the model from what it lists. Listing the models is the test: it needs the
 * endpoint to answer and the key to be accepted.
 */
export function EndpointModelPicker({ api, nodeId, type, baseUrl, apiKey, requireBaseUrl = true, value, onChange, invalid, invalidMessage }: {
  api: AgentSetupApi;
  nodeId: string;
  type: string;
  baseUrl: string;
  apiKey: string;
  /** A custom endpoint needs its address; a plain key tests the default provider. */
  requireBaseUrl?: boolean;
  value: string;
  onChange: (model: string) => void;
  invalid?: boolean;
  invalidMessage?: string;
}) {
  const t = useT();
  const [models, setModels] = useState<Model[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const ready = !!apiKey.trim() && (!requireBaseUrl || !!baseUrl.trim());
  const fetchModels = async () => {
    setLoading(true);
    setError('');
    try {
      const listed = await listTypedEndpointModels(api, nodeId, { type, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() }, t('agentSetup.endpointModelsFailed'));
      setModels(listed);
      if (!listed.length) setError(t('agentSetup.endpointModelsEmpty'));
    } catch (e) {
      setModels(null);
      setError(e instanceof Error && e.message ? e.message : t('agentSetup.endpointModelsFailed'));
    } finally {
      setLoading(false);
    }
  };
  return (
    <Field data-invalid={invalid || undefined}>
      <FieldLabel htmlFor="setup-key-model">{t('agentSetup.model')}</FieldLabel>
      <div className="flex gap-2">
        {models && models.length > 0 ? (
          <Select value={models.some((m) => m.id === value) ? value : undefined} onValueChange={onChange}>
            <SelectTrigger id="setup-key-model" className="h-10 min-w-0 flex-1 font-mono text-sm" data-testid="endpoint-model-select"><SelectValue placeholder={t('agentSetup.endpointModelsPick', { count: String(models.length) })} /></SelectTrigger>
            <SelectContent>{models.map((m) => <SelectItem key={m.id} value={m.id} className="font-mono">{m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}</SelectItem>)}</SelectContent>
          </Select>
        ) : (
          <Input id="setup-key-model" value={value} onChange={(event) => onChange(event.target.value)} placeholder={t('connect.nodeModelAuto')} aria-invalid={invalid || undefined} className="min-w-0 flex-1" />
        )}
        <Button type="button" variant="outline" className="shrink-0" onClick={() => void fetchModels()} disabled={!ready || loading} data-testid="endpoint-models-fetch">
          {loading ? <Spinner aria-hidden="true" /> : <PlugZap data-icon="inline-start" />}{t('agentSetup.endpointModelsFetch')}
        </Button>
      </div>
      {models && models.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p role="status" className="flex items-center gap-1.5 text-xs text-success"><CheckCircle2 className="size-3.5" />{t('agentSetup.endpointModelsOk', { count: String(models.length) })}</p>
          <Button type="button" variant="link" size="xs" className="h-auto w-fit px-0" onClick={() => setModels(null)}>{t('agentSetup.endpointModelsType')}</Button>
        </div>
      )}
      {!ready && <p className="text-xs text-muted-foreground">{t(requireBaseUrl ? 'agentSetup.endpointModelsNeedKey' : 'agentSetup.keyTestNeedKey')}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {invalid && invalidMessage && <FieldError>{invalidMessage}</FieldError>}
    </Field>
  );
}
