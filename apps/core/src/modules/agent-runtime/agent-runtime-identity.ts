import { createHash } from 'node:crypto';

function lengthPrefixedHash(parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const bytes = Buffer.from(part, 'utf8');
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.byteLength);
    hash.update(length).update(bytes);
  }
  return hash.digest('hex');
}

export function nativeRunKey(input: {
  readonly restoreEpoch: number;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
}): string {
  return lengthPrefixedHash([String(input.restoreEpoch), input.agentRegistrationId, input.connectorInstallationId, input.nativeSessionId, input.nativeTurnId]);
}

export function initialContextRequestId(runKey: string): string {
  return `initial:${lengthPrefixedHash([runKey, 'INITIAL'])}`;
}

export function explicitContextRequestFingerprint(input: {
  readonly runId: string;
  readonly baseExposureId: string;
  readonly queryText: string;
  readonly nativeCallerKey?: string | undefined;
}): string {
  const queryDigest = lengthPrefixedHash([input.queryText]);
  return lengthPrefixedHash([
    input.runId,
    input.baseExposureId,
    'EXPLICIT_REFRESH',
    queryDigest,
    ...(input.nativeCallerKey === undefined ? [] : [input.nativeCallerKey]),
  ]);
}

export function nativeTurnCoordinationId(input: {
  readonly restoreEpoch: number;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
}): string {
  return `native-turn:${lengthPrefixedHash([
    String(input.restoreEpoch),
    input.agentRegistrationId,
    input.connectorInstallationId,
    input.nativeSessionId,
    input.nativeTurnId,
  ])}`;
}
