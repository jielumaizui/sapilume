import { Buffer } from 'node:buffer';

/** One request or response frame, including the terminating newline. */
export const CREDENTIAL_BROKER_FRAME_MAX_BYTES = 64 * 1024;
/** Absolute lifetime for one local request; trickle traffic cannot extend it. */
export const CREDENTIAL_BROKER_REQUEST_DEADLINE_MS = 5_000;

export function credentialBrokerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function encodeCredentialBrokerFrame(payload) {
  const frame = `${JSON.stringify(payload)}\n`;
  if (Buffer.byteLength(frame, 'utf8') > CREDENTIAL_BROKER_FRAME_MAX_BYTES) {
    throw credentialBrokerError('CREDENTIAL_BROKER_FRAME_TOO_LARGE', 'credential broker frame exceeds its bounded protocol limit');
  }
  return frame;
}
