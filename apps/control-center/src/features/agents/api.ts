import { AgentsCommandResponseSchema } from '@sapilume/core/control-center-contract';
import type { AgentConnectionPreference } from '@sapilume/core/user-control-contract';
import { authenticatedClient } from '../../api/authenticated-client';

async function agentsCommand(path: string, body?: unknown) {
  return AgentsCommandResponseSchema.parse(await authenticatedClient.postJson(path, body));
}

export function setAgentConnectionPreference(
  agentRegistrationId: string,
  preference: AgentConnectionPreference,
) {
  return agentsCommand('/api/v1/user-control/agents/preference', {
    agentRegistrationId,
    preference,
  });
}

export function reprobeAgents() {
  return agentsCommand('/api/v1/agents/reprobe');
}

export function rebindAgent(agentRegistrationId: string) {
  return agentsCommand('/api/v1/user-control/agents/rebind', { agentRegistrationId });
}

export function addAgentProjectMapping(
  agentRegistrationId: string,
  kind: 'cwd' | 'native_session',
  key: string,
  projectId: string,
) {
  return agentsCommand('/api/v1/user-control/agents/project-mappings', {
    agentRegistrationId,
    connectorInstallationId: null,
    kind,
    key,
    projectId,
  });
}

export function removeAgentProjectMapping(mappingId: string) {
  return agentsCommand('/api/v1/user-control/agents/project-mappings/remove', { mappingId });
}

export function setAgentDefaultProject(agentRegistrationId: string, projectId: string | null) {
  return agentsCommand('/api/v1/user-control/agents/default-project', {
    agentRegistrationId,
    projectId,
  });
}
