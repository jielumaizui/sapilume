import type { ControlCenterSession } from '@sapilume/core/control-center-contract';
import { authenticatedClient } from './authenticated-client';

export function fetchSession(): Promise<ControlCenterSession> {
  return authenticatedClient.loadSession();
}
