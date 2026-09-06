export const CREDENTIAL_BROKER_FRAME_MAX_BYTES: number;
export const CREDENTIAL_BROKER_REQUEST_DEADLINE_MS: number;

export interface CredentialBrokerError extends Error {
  code: string;
}

export function credentialBrokerError(code: string, message: string): CredentialBrokerError;
export function encodeCredentialBrokerFrame(payload: unknown): string;
