import { AgentsCommandResponseSchema } from '@sapilume/core/control-center/system-contract';
import { ConfigurationCatalogResponseSchema, ConfigurationHistoryResponseSchema } from '@sapilume/core/control-center/user-control-contract';
import { type AgentConnectionPreference, type Locale, UserControlCommandResponseSchema } from '@sapilume/core/user-control-contract';
import { type ApiPath, type BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

export class UserControlClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  chooseLocale(locale: Locale) {
    return this.userControlCommand('/api/v1/user-control/locale', { locale });
  }

  acknowledgeBookmark() {
    return this.userControlCommand('/api/v1/user-control/onboarding/bookmark', {});
  }

  completeOnboarding(locale: Locale) {
    return this.userControlCommand('/api/v1/user-control/onboarding/complete', { locale });
  }

  restartOnboarding() {
    return this.userControlCommand('/api/v1/user-control/onboarding/restart', {});
  }

  setAgentConnectionPreference(agentRegistrationId: string, preference: AgentConnectionPreference) {
    return this.agentsCommand('/api/v1/user-control/agents/preference', {
      agentRegistrationId,
      preference,
    });
  }

  reprobeAgents() {
    return this.agentsCommand('/api/v1/agents/reprobe', {});
  }

  rebindAgent(agentRegistrationId: string) {
    return this.agentsCommand('/api/v1/user-control/agents/rebind', { agentRegistrationId });
  }

  configurationCatalog(signal?: AbortSignal) {
    return this.transport.read(ConfigurationCatalogResponseSchema, '/api/v1/configuration/catalog', undefined, signal).then((response) => response.entries);
  }

  configurationHistory(key: string, input: { readonly cursor: string | null; readonly limit: number }, signal?: AbortSignal) {
    return this.transport.read(
      ConfigurationHistoryResponseSchema,
      '/api/v1/configuration/history',
      queryOf({ key, cursor: input.cursor ?? undefined, limit: input.limit }),
      signal,
    );
  }

  changeConfiguration(changes: Array<{ key: string; value: number; expectedRevision: number }>) {
    return this.transport.enqueueCommand(
      'configuration',
      async () => ConfigurationCatalogResponseSchema.parse(await this.transport.command('/api/v1/configuration/changes', { changes })).entries,
    );
  }

  resetConfiguration(key: string, expectedRevision: number) {
    return this.transport.enqueueCommand(
      'configuration',
      async () =>
        ConfigurationCatalogResponseSchema.parse(
          await this.transport.command('/api/v1/configuration/reset', {
            key,
            expectedRevision,
          }),
        ).entries,
    );
  }

  private userControlCommand(path: ApiPath, body?: unknown) {
    return this.transport.enqueueCommand(
      'user-control',
      async () => UserControlCommandResponseSchema.parse(await this.transport.command(path, body)).userControl,
    );
  }

  private agentsCommand(path: ApiPath, body?: unknown) {
    return this.transport.enqueueCommand('agents', async () => AgentsCommandResponseSchema.parse(await this.transport.command(path, body)));
  }
}

export const userControlClient = new UserControlClient();
