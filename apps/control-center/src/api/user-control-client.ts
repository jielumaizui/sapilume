import type { EvidenceAnswerQualificationStatusResponse } from '@sapilume/core/control-center/context-contract';
import { AgentsCommandResponseSchema } from '@sapilume/core/control-center/system-contract';
import {
  ConfigurationCatalogResponseSchema,
  ConfigurationHistoryResponseSchema,
  ModelProfileResponseSchema,
  type ModelRoleProfilesView,
  ModelRoleProfilesResponseSchema,
  type ModelProfilesOverviewResponse,
  ModelProfilesOverviewResponseSchema,
  type ModelProfileView,
  type VectorIndexStatusResponse,
  VectorIndexStatusResponseSchema,
} from '@sapilume/core/control-center/user-control-contract';
import type { AgentConnectionPreference, ModelRole, ModelAdapterKind, LlmStructuredOutputMode } from '@sapilume/core/user-control-contract';
import { type Locale, UserControlCommandResponseSchema } from '@sapilume/core/user-control-contract';
import { ApiCommandError, type ApiPath, type BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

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

  modelProfilesOverview(): Promise<ModelProfilesOverviewResponse['profiles']> {
    return this.transport.read(ModelProfilesOverviewResponseSchema, '/api/v1/model-profiles').then((response) => response.profiles);
  }

  modelProfiles(role: ModelRole): Promise<ModelRoleProfilesView> {
    return this.transport.read(ModelRoleProfilesResponseSchema, `/api/v1/model-profiles/${role.toLowerCase()}`).then((response) => response.profiles);
  }

  modelProfileById(role: ModelRole, profileId: string): Promise<ModelProfileView> {
    return this.transport
      .read(ModelProfileResponseSchema, `/api/v1/model-profiles/${role.toLowerCase()}/profiles/${encodeURIComponent(profileId)}`)
      .then((response) => {
        if (response.profile === null) throw new Error('Exact model profile response was empty');
        return response.profile;
      });
  }

  removeModelProfile(role: ModelRole, profileId: string, expectedGeneration: number): Promise<void> {
    return this.transport.enqueueCommand(`model-profile-${role}`, async () => {
      await this.transport.command(`/api/v1/model-profiles/${role.toLowerCase()}/profiles/${encodeURIComponent(profileId)}`, { expectedGeneration }, 'DELETE');
    });
  }

  saveModelProfile(
    input:
      | {
          role: 'LLM';
          adapterKind?: ModelAdapterKind | undefined;
          structuredOutput?: LlmStructuredOutputMode | undefined;
          profileId?: string | undefined;
          expectedGeneration?: number | undefined;
          endpointUrl: string;
          modelId: string;
          credential: { action: 'keep' } | { action: 'set'; secret: string } | { action: 'clear' };
          inputBudgetTokens: number;
          outputBudgetTokens: number;
          timeoutMs: number;
        }
      | {
          role: 'EMBEDDING';
          profileId?: string | undefined;
          expectedGeneration?: number | undefined;
          endpointUrl: string;
          modelId: string;
          credential: { action: 'keep' } | { action: 'set'; secret: string } | { action: 'clear' };
          dimension: number;
          timeoutMs: number;
        }
      | {
          role: 'RERANKER';
          profileId?: string | undefined;
          expectedGeneration?: number | undefined;
          endpointUrl: string;
          modelId: string;
          credential: { action: 'keep' } | { action: 'set'; secret: string } | { action: 'clear' };
          candidateLimit: number;
          timeoutMs: number;
        },
  ): Promise<ModelProfileView> {
    const { role, ...command } = input;
    return this.profileCommand(`/api/v1/model-profiles/${role.toLowerCase()}`, command, 'PUT', 'SAVE', role);
  }

  smokeModelProfile(role: ModelRole, input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand(`/api/v1/model-profiles/${role.toLowerCase()}/smoke`, input, 'POST', 'SMOKE', role);
  }

  reverifyApprovedModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand('/api/v1/model-profiles/llm/reverify-approved', input, 'POST', 'SMOKE', 'LLM');
  }

  activateModelProfile(role: ModelRole, input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand(`/api/v1/model-profiles/${role.toLowerCase()}/activate`, input, 'POST', 'ACTIVATE', role);
  }

  vectorIndexStatus(signal?: AbortSignal): Promise<VectorIndexStatusResponse> {
    return this.transport.read(VectorIndexStatusResponseSchema, '/api/v1/vector-index', undefined, signal);
  }

  rebuildVectorIndex(): Promise<VectorIndexStatusResponse> {
    return this.transport.enqueueCommand('vector-index', async () =>
      VectorIndexStatusResponseSchema.parse(await this.transport.command('/api/v1/vector-index/rebuild', {})),
    );
  }

  async evidenceAnswerQualificationStatus(signal?: AbortSignal): Promise<EvidenceAnswerQualificationStatusResponse> {
    const { EvidenceAnswerQualificationStatusResponseSchema } = await import('@sapilume/core/control-center/context-contract');
    return this.transport.read(EvidenceAnswerQualificationStatusResponseSchema, '/api/v1/evidence-answer/qualification', undefined, signal);
  }

  qualifyEvidenceAnswer(modelIdentityKind: 'IMMUTABLE_REVISION' | 'MUTABLE_ALIAS'): Promise<EvidenceAnswerQualificationStatusResponse> {
    return this.transport.enqueueCommand('evidence-answer-qualification', async () =>
      (await import('@sapilume/core/control-center/context-contract')).EvidenceAnswerQualificationStatusResponseSchema.parse(
        await this.transport.command('/api/v1/evidence-answer/qualification', {
          modelIdentityKind,
        }),
      ),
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

  private profileCommand(
    path: ApiPath,
    input: unknown,
    method: 'POST' | 'PUT',
    operation: 'SAVE' | 'SMOKE' | 'ACTIVATE',
    role: ModelRole,
  ): Promise<ModelProfileView> {
    return this.transport.enqueueCommand(`model-profile:${role}`, async () => {
      const { profile } = ModelProfileResponseSchema.parse(await this.transport.command(path, input, method));
      if (profile === null) {
        throw new ApiCommandError(`MODEL_PROFILE_${operation}_FAILED`, 500, undefined);
      }
      return profile;
    });
  }
}

export const userControlClient = new UserControlClient();
