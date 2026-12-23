import type { AgentCatalogModel } from './types';

/**
 * The reasoning effort levels to offer for `modelId`, from what the agent's
 * CLI reported for each model. With no model picked: the levels of the CLI's
 * default model where it names one, otherwise only the levels every reported
 * model accepts, so the choice is valid whichever model the CLI lands on.
 */
export function effortLevelsFor(models: AgentCatalogModel[] | null, modelId: string): string[] {
  if (!models?.length) return [];
  if (modelId) return models.find((m) => m.id === modelId)?.efforts ?? [];
  const cliDefault = models.find((m) => m.cliDefault);
  if (cliDefault) return cliDefault.efforts ?? [];
  const lists = models.map((m) => m.efforts ?? []).filter((efforts) => efforts.length);
  if (!lists.length) return [];
  return lists[0].filter((level) => lists.every((efforts) => efforts.includes(level)));
}
