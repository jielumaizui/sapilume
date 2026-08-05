import {
  ProjectCommandResponseSchema,
  type ProjectCommandResponse,
} from '@sapilume/core/user-control-contract';
import { authenticatedClient } from '../../api/authenticated-client';

async function projectCommand(path: string, body: unknown): Promise<ProjectCommandResponse> {
  return ProjectCommandResponseSchema.parse(await authenticatedClient.postJson(path, body));
}

export function createProject(name: string) {
  return projectCommand('/api/v1/user-control/projects', { name });
}

export function renameProject(projectId: string, name: string) {
  return projectCommand('/api/v1/user-control/projects/rename', { projectId, name });
}

export function selectProject(projectId: string) {
  return projectCommand('/api/v1/user-control/projects/select', { projectId });
}
