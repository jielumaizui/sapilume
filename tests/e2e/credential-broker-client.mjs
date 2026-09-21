import { Buffer } from 'node:buffer';
import { createConnection } from 'node:net';
import {
  CREDENTIAL_BROKER_FRAME_MAX_BYTES,
  CREDENTIAL_BROKER_REQUEST_DEADLINE_MS,
  credentialBrokerError,
  encodeCredentialBrokerFrame,
} from './credential-broker-protocol.mjs';

function brokerResponse(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.ok !== 'boolean') {
    throw credentialBrokerError('CREDENTIAL_BROKER_RESPONSE_INVALID', 'credential broker returned an invalid response frame');
  }
  if (raw.ok) {
    if (!Object.hasOwn(raw, 'result') || raw.result === null || typeof raw.result !== 'object' || Array.isArray(raw.result)) {
      throw credentialBrokerError('CREDENTIAL_BROKER_RESPONSE_INVALID', 'credential broker success omitted a valid result');
    }
    return { ok: true, result: raw.result };
  }
  const error = credentialBrokerError(
    typeof raw.error?.code === 'string' ? raw.error.code : 'CREDENTIAL_BROKER_REQUEST_FAILED',
    typeof raw.error?.message === 'string' ? raw.error.message : 'credential broker failed',
  );
  return { ok: false, error };
}

export class BrokerSecureCredentialStore {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.presentCredentials = new Set();
  }

  credentialKey(service, account) {
    return `${service}\u0000${account}`;
  }

  request(payload) {
    let requestFrame;
    try {
      requestFrame = encodeCredentialBrokerFrame(payload);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolveRequest, rejectRequest) => {
      const connection = createConnection(this.socketPath);
      let buffer = Buffer.alloc(0);
      let receivedBytes = 0;
      let response = null;
      let pendingFailure = null;
      let settled = false;
      const deadline = setTimeout(() => {
        fail(credentialBrokerError('CREDENTIAL_BROKER_DEADLINE_EXCEEDED', 'credential broker request did not settle before its deadline'));
      }, CREDENTIAL_BROKER_REQUEST_DEADLINE_MS);
      const cleanup = () => {
        clearTimeout(deadline);
        connection.off('data', onData);
        connection.off('connect', onConnect);
        connection.off('end', onEnd);
        connection.off('error', onError);
        connection.off('close', onClose);
      };
      const fail = (error) => {
        if (settled || pendingFailure !== null) return;
        pendingFailure = error;
        connection.destroy();
      };
      const onConnect = () => connection.write(requestFrame);
      const onData = (chunk) => {
        if (response !== null) {
          fail(credentialBrokerError('CREDENTIAL_BROKER_RESPONSE_INVALID', 'credential broker returned more than one response frame'));
          return;
        }
        receivedBytes += chunk.byteLength;
        if (receivedBytes > CREDENTIAL_BROKER_FRAME_MAX_BYTES) {
          fail(credentialBrokerError('CREDENTIAL_BROKER_FRAME_TOO_LARGE', 'credential broker response exceeds its bounded protocol limit'));
          return;
        }
        buffer = Buffer.concat([buffer, chunk], receivedBytes);
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) return;
        if (buffer.byteLength !== newline + 1) {
          fail(credentialBrokerError('CREDENTIAL_BROKER_RESPONSE_INVALID', 'credential broker returned trailing data after its response frame'));
          return;
        }
        try {
          response = brokerResponse(JSON.parse(buffer.subarray(0, newline).toString('utf8')));
          connection.end();
        } catch (error) {
          fail(
            error?.code === 'CREDENTIAL_BROKER_RESPONSE_INVALID'
              ? error
              : credentialBrokerError('CREDENTIAL_BROKER_RESPONSE_INVALID', 'credential broker returned malformed JSON'),
          );
        }
      };
      const onEnd = () => {
        if (response === null && pendingFailure === null) {
          fail(credentialBrokerError('CREDENTIAL_BROKER_EOF_BEFORE_FRAME', 'credential broker ended before a complete response frame'));
        }
      };
      const onError = (error) => {
        fail(credentialBrokerError('CREDENTIAL_BROKER_TRANSPORT_FAILED', `credential broker transport failed: ${error.message}`));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (pendingFailure !== null) {
          rejectRequest(pendingFailure);
        } else if (response === null) {
          rejectRequest(credentialBrokerError('CREDENTIAL_BROKER_CLOSED_BEFORE_FRAME', 'credential broker closed before a complete response frame'));
        } else if (response.ok) {
          resolveRequest(response.result);
        } else {
          rejectRequest(response.error);
        }
      };
      connection.once('connect', onConnect);
      connection.on('data', onData);
      connection.once('end', onEnd);
      connection.once('error', onError);
      connection.once('close', onClose);
    });
  }

  async read(service, account) {
    const result = await this.request({ operation: 'read', service, account });
    const key = this.credentialKey(service, account);
    if (result.value === null) this.presentCredentials.delete(key);
    else this.presentCredentials.add(key);
    return result.value;
  }

  isPresent(service, account) {
    return this.presentCredentials.has(this.credentialKey(service, account));
  }

  async create(service, account, secret) {
    await this.request({ operation: 'create', service, account, secret });
    this.presentCredentials.add(this.credentialKey(service, account));
  }

  async delete(service, account) {
    await this.request({ operation: 'delete', service, account });
    this.presentCredentials.delete(this.credentialKey(service, account));
  }

  // The broker has no OS access-policy surface; the isolated store reports the
  // exact presence and never drifts, matching the in-memory test store.
  async inspect(service, account) {
    const value = await this.read(service, account);
    return { presence: value === null ? 'ABSENT' : 'PRESENT', accessPolicy: 'CURRENT' };
  }

  async repairAccess(_service, _account) {}
}

export function brokerCredentialReader(socketPath) {
  const store = new BrokerSecureCredentialStore(socketPath);
  return (service, account) => store.read(service, account);
}
