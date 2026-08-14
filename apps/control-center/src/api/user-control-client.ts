import {
  ConfigurationCatalogResponseSchema,
  ConfigurationHistoryResponseSchema,
  ModelProfileResponseSchema,
  ModelProfilesOverviewResponseSchema,
  VectorIndexStatusResponseSchema,
  type ModelProfileView,
  type ModelProfilesOverviewResponse,
  type VectorIndexStatusResponse,
} from '@sapilume/core/control-center/user-control-contract';
import { AgentsCommandResponseSchema } from '@sapilume/core/control-center/system-contract';
import type { AgentConnectionPreference } from '@sapilume/core/user-control-contract';
import {
  UserControlCommandResponseSchema,
  type Locale,
} from '@sapilume/core/user-control-contract';
import {
  ApiCommandError,
  BrowserSessionTransport,
  browserSessionTransport,
  type ApiPath,
} from './transport';

export class UserControlClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  chooseLocale(locale: Locale) {
    return this.userControlCommand('/api/v1/user-control/locale', { locale });
  }

  acknowledgeBookmark() {
    return this.userControlCommand('/api/v1/user-control/onboarding/bookmark');
  }

  completeOnboarding(locale: Locale) {
    return this.userControlCommand('/api/v1/user-control/onboarding/complete', { locale });
  }

  restartOnboarding() {
    return this.userControlCommand('/api/v1/user-control/onboarding/restart');
  }

  setAgentConnectionPreference(
    agentRegistrationId: string,
    preference: AgentConnectionPreference,
  ) {
    return this.agentsCommand('/api/v1/user-control/agents/preference', {
      agentRegistrationId,
      preference,
    });
  }

  reprobeAgents() {
    return this.agentsCommand('/api/v1/agents/reprobe');
  }

  rebindAgent(agentRegistrationId: string) {
    return this.agentsCommand('/api/v1/user-control/agents/rebind', { agentRegistrationId });
  }

  configurationCatalog() {
    return this.transport.read(
      ConfigurationCatalogResponseSchema,
      '/api/v1/configuration/catalog',
    ).then((response) => response.entries);
  }

  configurationHistory(key: string) {
    return this.transport.read(
      ConfigurationHistoryResponseSchema,
      '/api/v1/configuration/history',
      { key },
    ).then((response) => response.revisions);
  }

  changeConfiguration(changes: Array<{ key: string; value: number; expectedRevision: number }>) {
    return this.transport.enqueueCommand('configuration', async () =>
      ConfigurationCatalogResponseSchema.parse(
        await this.transport.command('/api/v1/configuration/changes', { changes }),
      ).entries,
    );
  }

  resetConfiguration(key: string, expectedRevision: number) {
    return this.transport.enqueueCommand('configuration', async () =>
      ConfigurationCatalogResponseSchema.parse(
        await this.transport.command('/api/v1/configuration/reset', {
          key,
          expectedRevision,
        }),
      ).entries,
    );
  }

  modelProfilesOverview(): Promise<ModelProfilesOverviewResponse['profiles']> {
    return this.transport.read(
      ModelProfilesOverviewResponseSchema,
      '/api/v1/model-profiles',
    ).then((response) => response.profiles);
  }

  llmModelProfile(): Promise<ModelProfileView | null> {
    return this.transport.read(
      ModelProfileResponseSchema,
      '/api/v1/model-profiles/llm',
    ).then((response) => response.profile);
  }

  saveLlmModelProfile(input: {
    profileId?: string | undefined;
    expectedGeneration?: number | undefined;
    endpointUrl: string;
    modelId: string;
    credential:
      | { action: 'keep' }
      | { action: 'set'; secret: string }
      | { action: 'clear' };
    inputBudgetTokens: number;
    outputBudgetTokens: number;
    timeoutMs: number;
  }): Promise<ModelProfileView> {
    return this.profileCommand('/api/v1/model-profiles/llm', input, 'PUT', 'SAVE');
  }

  smokeLlmModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand('/api/v1/model-profiles/llm/smoke', input, 'POST', 'SMOKE');
  }

  activateLlmModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand('/api/v1/model-profiles/llm/activate', input, 'POST', 'ACTIVATE');
  }

  embeddingModelProfile(): Promise<ModelProfileView | null> {
    return this.transport.read(
      ModelProfileResponseSchema,
      '/api/v1/model-profiles/embedding',
    ).then((response) => response.profile);
  }

  saveEmbeddingModelProfile(input: {
    profileId?: string | undefined;
    expectedGeneration?: number | undefined;
    endpointUrl: string;
    modelId: string;
    credential:
      | { action: 'keep' }
      | { action: 'set'; secret: string }
      | { action: 'clear' };
    dimension: number;
    timeoutMs: number;
  }): Promise<ModelProfileView> {
    return this.profileCommand('/api/v1/model-profiles/embedding', input, 'PUT', 'SAVE');
  }

  smokeEmbeddingModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand('/api/v1/model-profiles/embedding/smoke', input, 'POST', 'SMOKE');
  }

  activateEmbeddingModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand('/api/v1/model-profiles/embedding/activate', input, 'POST', 'ACTIVATE');
  }

  vectorIndexStatus(): Promise<VectorIndexStatusResponse> {
    return this.transport.read(VectorIndexStatusResponseSchema, '/api/v1/vector-index');
  }

  rebuildVectorIndex(): Promise<VectorIndexStatusResponse> {
    return this.transport.enqueueCommand('vector-index', async () =>
      VectorIndexStatusResponseSchema.parse(
        await this.transport.command('/api/v1/vector-index/rebuild', {}),
      ),
    );
  }

  private userControlCommand(path: ApiPath, body?: unknown) {
    return this.transport.enqueueCommand('user-control', async () =>
      UserControlCommandResponseSchema.parse(
        await this.transport.command(path, body),
      ).userControl,
    );
  }

  private agentsCommand(path: ApiPath, body?: unknown) {
    return this.transport.enqueueCommand('agents', async () =>
      AgentsCommandResponseSchema.parse(await this.transport.command(path, body)),
    );
  }

  private profileCommand(
    path: ApiPath,
    input: unknown,
    method: 'POST' | 'PUT',
    operation: 'SAVE' | 'SMOKE' | 'ACTIVATE',
  ): Promise<ModelProfileView> {
    return this.transport.enqueueCommand('model-profile', async () => {
      const { profile } = ModelProfileResponseSchema.parse(
        await this.transport.command(path, input, method),
      );
      if (profile === null) {
        throw new ApiCommandError(`MODEL_PROFILE_${operation}_FAILED`, 500, undefined);
      }
      return profile;
    });
  }
}

export const userControlClient = new UserControlClient();
