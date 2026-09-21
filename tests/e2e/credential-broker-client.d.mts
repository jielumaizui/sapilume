import type { CredentialAccessObservation } from '../../apps/core/src/platform/platform-adapter.js';

export class BrokerSecureCredentialStore {
  constructor(socketPath: string);
  request(payload: Record<string, unknown>): Promise<unknown>;
  read(service: string, account: string): Promise<string | null>;
  isPresent(service: string, account: string): boolean;
  create(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
  inspect(service: string, account: string): Promise<CredentialAccessObservation>;
  repairAccess(service: string, account: string): Promise<void>;
}

export function brokerCredentialReader(socketPath: string): (service: string, account: string) => Promise<string | null>;
