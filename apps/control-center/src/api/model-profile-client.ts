import { ReviewQuestionResultSchema } from '@sapilume/core/control-center/judgment-contract';
import { TaskQueryInterpretationSchema, type EvidenceAnswerQualificationStatusResponse } from '@sapilume/core/control-center/context-contract';
import {
  ModelProfileResponseSchema,
  type ModelRoleProfilesView,
  ModelRoleProfilesResponseSchema,
  type ModelProfilesOverviewResponse,
  ModelProfilesOverviewResponseSchema,
  type ModelProfileView,
  type VectorIndexStatusResponse,
  VectorIndexStatusResponseSchema,
} from '@sapilume/core/control-center/user-control-contract';
import type { ModelRole, ModelAdapterKind, LlmStructuredOutputMode } from '@sapilume/core/user-control-contract';
import { CapabilityBuildPreviewSchema, ProblemAnalysisResultSchema } from '@sapilume/core/control-center/capability-contract';
import { ApiCommandError, type ApiPath, type BrowserSessionTransport, browserSessionTransport } from './transport';

/** Model configuration is loaded by its settings and improvement consumers. */
export class ModelProfileClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  previewProblemAnalysis(input: { profileId: string; expectedGeneration: number }) {
    return this.transport.enqueueCommand('model-profile:LLM', async () =>
      ProblemAnalysisResultSchema.parse(await this.transport.command('/api/v1/model-profiles/llm/problem-analysis-preview', input)),
    );
  }

  previewCapabilityBuild(input: { profileId: string; expectedGeneration: number }) {
    return this.transport.enqueueCommand('model-profile:LLM', async () =>
      CapabilityBuildPreviewSchema.parse(await this.transport.command('/api/v1/model-profiles/llm/capability-build-preview', input)),
    );
  }

  previewTaskQuery(input: { profileId: string; expectedGeneration: number }) {
    return this.transport.enqueueCommand('model-profile:LLM', async () =>
      TaskQueryInterpretationSchema.parse(await this.transport.command('/api/v1/model-profiles/llm/task-query-preview', input)),
    );
  }

  previewReviewQuestion(input: { profileId: string; expectedGeneration: number }) {
    return this.transport.enqueueCommand('model-profile:LLM', async () =>
      ReviewQuestionResultSchema.parse(await this.transport.command('/api/v1/model-profiles/llm/review-question-preview', input)),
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

export const modelProfileClient = new ModelProfileClient();
