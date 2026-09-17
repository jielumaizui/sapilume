import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import { ConfigurationCatalog } from '../application/configuration-catalog.js';
import { AgentRuntimeConfiguration } from '../modules/agent-runtime/agent-runtime-configuration.js';
import { CognitionConfiguration } from '../modules/cognition/cognition-configuration.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import { ContextConfiguration } from '../modules/context/context-configuration.js';
import { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import { StorageWarningConfiguration } from '../modules/data-lifecycle/storage-warning-configuration.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { UserControl } from '../modules/user-control/user-control.js';

export function buildConfigurationStack(
  sourceEvidence: SourceEvidence,
  store: SqliteConfigurationRepository,
  userControl: UserControl,
  contextRepository: SqliteContextRepository,
) {
  const cognitionConfiguration = new CognitionConfiguration(store);
  const contextConfiguration = new ContextConfiguration(store, (days) => contextRepository.tightenRetentionDays(days));
  const distillationConfiguration = new DistillationConfiguration({
    configurationStore: store,
    activeModelBudgets: () => {
      const active = userControl.listCognitionModelProfiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
      return active === undefined || active.limits.kind !== 'LLM'
        ? null
        : { inputBudgetTokens: active.limits.inputBudgetTokens, outputBudgetTokens: active.limits.outputBudgetTokens };
    },
  });
  const evolutionConfiguration = new EvolutionConfiguration(store);
  const storageWarningConfiguration = new StorageWarningConfiguration(store);
  const configurationCatalog = new ConfigurationCatalog(
    sourceEvidence,
    cognitionConfiguration,
    distillationConfiguration,
    contextConfiguration,
    new AgentRuntimeConfiguration(store),
    evolutionConfiguration,
    storageWarningConfiguration,
  );
  return { cognitionConfiguration, contextConfiguration, distillationConfiguration, evolutionConfiguration, configurationCatalog };
}
