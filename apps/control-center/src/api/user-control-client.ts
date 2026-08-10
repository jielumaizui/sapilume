import {
  ConfigurationCatalogResponseSchema,
  ConfigurationHistoryResponseSchema,
  LlmModelProfileResponseSchema,
  type LlmModelProfileView,
} from '@sapilume/core/control-center/user-control-contract';
import { AgentsCommandResponseSchema } from '@sapilume/core/control-center/system-contract';
import type { AgentConnectionPreference } from '@sapilume/core/user-control-contract';
import {
  ProjectCommandResponseSchema,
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

  createProject(name: string) {
    return this.projectCommand('/api/v1/user-control/projects', { name });
  }

  renameProject(projectId: string, name: string) {
    return this.projectCommand('/api/v1/user-control/projects/rename', { projectId, name });
  }

  selectProject(projectId: string) {
    return this.projectCommand('/api/v1/user-control/projects/select', { projectId });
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

  addAgentProjectMapping(
    agentRegistrationId: string,
    kind: 'cwd' | 'native_session',
    key: string,
    projectId: string,
  ) {
    return this.agentsCommand('/api/v1/user-control/agents/project-mappings', {
      agentRegistrationId,
      connectorInstallationId: null,
      kind,
      key,
      projectId,
    });
  }

  removeAgentProjectMapping(mappingId: string) {
    return this.agentsCommand('/api/v1/user-control/agents/project-mappings/remove', {
      mappingId,
    });
  }

  setAgentDefaultProject(agentRegistrationId: string, projectId: string | null) {
    return this.agentsCommand('/api/v1/user-control/agents/default-project', {
      agentRegistrationId,
      projectId,
    });
  }

  configurationCatalog() {
    return this.transport.enqueueCommand(async () =>
      ConfigurationCatalogResponseSchema.parse(
        await this.transport.get('/api/v1/configuration/catalog'),
      ).entries,
    );
  }

  configurationHistory(key: string) {
    return this.transport.enqueueCommand(async () =>
      ConfigurationHistoryResponseSchema.parse(
        await this.transport.get('/api/v1/configuration/history', { key }),
      ).revisions,
    );
  }

  changeConfiguration(changes: Array<{ key: string; value: number; expectedRevision: number }>) {
    return this.transport.enqueueCommand(async () =>
      ConfigurationCatalogResponseSchema.parse(
        await this.transport.command('/api/v1/configuration/changes', { changes }),
      ).entries,
    );
  }

  resetConfiguration(key: string, expectedRevision: number) {
    return this.transport.enqueueCommand(async () =>
      ConfigurationCatalogResponseSchema.parse(
        await this.transport.command('/api/v1/configuration/reset', {
          key,
          expectedRevision,
        }),
      ).entries,
    );
  }

  llmModelProfile(): Promise<LlmModelProfileView | null> {
    return this.transport.enqueueCommand(async () =>
      LlmModelProfileResponseSchema.parse(
        await this.transport.get('/api/v1/model-profiles/llm'),
      ).profile,
    );
  }

  saveLlmModelProfile(input: {
    profileId?: string | undefined;
    endpointUrl: string;
    modelId: string;
    credential:
      | { action: 'keep' }
      | { action: 'set'; secret: string }
      | { action: 'clear' };
    inputBudgetTokens: number;
    outputBudgetTokens: number;
  }): Promise<LlmModelProfileView> {
    return this.profileCommand('/api/v1/model-profiles/llm', input, 'PUT', 'SAVE');
  }

  smokeLlmModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand('/api/v1/model-profiles/llm/smoke', input, 'POST', 'SMOKE');
  }

  activateLlmModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.profileCommand('/api/v1/model-profiles/llm/activate', input, 'POST', 'ACTIVATE');
  }

  private userControlCommand(path: ApiPath, body?: unknown) {
    return this.transport.enqueueCommand(async () =>
      UserControlCommandResponseSchema.parse(
        await this.transport.command(path, body),
      ).userControl,
    );
  }

  private projectCommand(path: ApiPath, body: unknown) {
    return this.transport.enqueueCommand(async () =>
      ProjectCommandResponseSchema.parse(await this.transport.command(path, body)),
    );
  }

  private agentsCommand(path: ApiPath, body?: unknown) {
    return this.transport.enqueueCommand(async () =>
      AgentsCommandResponseSchema.parse(await this.transport.command(path, body)),
    );
  }

  private profileCommand(
    path: ApiPath,
    input: unknown,
    method: 'POST' | 'PUT',
    operation: 'SAVE' | 'SMOKE' | 'ACTIVATE',
  ): Promise<LlmModelProfileView> {
    return this.transport.enqueueCommand(async () => {
      const { profile } = LlmModelProfileResponseSchema.parse(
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
