import { readFileSync } from 'node:fs';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request } from 'node:https';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { ModelTransport } from '../adapters/cognition-model/openai-compatible-adapter.js';

const FIXTURE_DIR = fileURLToPath(new URL('../../test-fixtures/loopback-https', import.meta.url));

export type LoopbackHttpsLifecycleEvent = 'body-cancelled' | 'body-closed' | 'body-errored' | 'decoder-closed' | 'request-closed' | 'response-closed';

/** The test-only loopback TLS identity (see README.txt in the fixture). */
export function loopbackHttpsCertificate(): { cert: string; key: string } {
  return {
    cert: readFileSync(`${FIXTURE_DIR}/cert.pem`, 'utf8'),
    key: readFileSync(`${FIXTURE_DIR}/key.pem`, 'utf8'),
  };
}

function interruptedResponseError(kind: string): Error {
  return new Error(`sapilume-test-transport-response-${kind}`);
}

/**
 * A ModelTransport over real loopback TLS (node:https) trusting only the
 * test fixture certificate. Response bodies stream through a real web
 * ReadableStream so byte-cap, slow-body and abort semantics stay real; the
 * caller's signal destroys the complete request/response/decoder chain.
 */
export function loopbackHttpsTransport(onLifecycle?: ((event: LoopbackHttpsLifecycleEvent) => void) | undefined): ModelTransport {
  const { cert } = loopbackHttpsCertificate();
  return (url, init) =>
    new Promise<Response>((resolvePromise, rejectPromise) => {
      let request_: ClientRequest;
      let response_: IncomingMessage | null = null;
      let decoded_: Readable | null = null;
      let bodyController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let outerSettled = false;
      let responseDelivered = false;
      let bodySettled = false;

      const removeAbortListener = (): void => init.signal.removeEventListener('abort', onAbort);
      const destroyTransportChain = (): void => {
        if (decoded_ !== null && decoded_ !== response_ && !decoded_.destroyed) decoded_.destroy();
        if (response_ !== null && !response_.destroyed) response_.destroy();
        if (!request_.destroyed) request_.destroy();
      };
      const settleBeforeResponse = (error: Error): void => {
        if (outerSettled) return;
        outerSettled = true;
        removeAbortListener();
        rejectPromise(error);
      };
      const settleBody = (outcome: 'cancelled' | 'closed' | 'errored', error?: Error): void => {
        if (bodySettled) return;
        bodySettled = true;
        removeAbortListener();
        if (outcome === 'errored') {
          bodyController?.error(error ?? interruptedResponseError('error'));
          onLifecycle?.('body-errored');
          destroyTransportChain();
          return;
        }
        if (outcome === 'closed') {
          bodyController?.close();
          onLifecycle?.('body-closed');
          return;
        }
        onLifecycle?.('body-cancelled');
        destroyTransportChain();
      };
      const onAbort = (): void => {
        const error = new Error('sapilume-test-transport-abort');
        if (responseDelivered) settleBody('errored', error);
        else {
          settleBeforeResponse(error);
          destroyTransportChain();
        }
      };

      request_ = request(
        url,
        {
          method: init.method,
          headers: init.headers,
          ca: cert,
          servername: 'localhost',
        },
        (response) => {
          if (outerSettled) {
            response.destroy();
            return;
          }
          response_ = response;
          response.once('close', () => onLifecycle?.('response-closed'));
          // Match fetch's transparent content-encoding handling: the adapter
          // measures decoded bytes, so the shim decodes and drops the
          // content-length/content-encoding headers exactly like undici.
          const encoding = response.headers['content-encoding'];
          const decoded =
            encoding === 'gzip'
              ? response.pipe(createGunzip())
              : encoding === 'deflate'
                ? response.pipe(createInflate())
                : encoding === 'br'
                  ? response.pipe(createBrotliDecompress())
                  : response;
          decoded_ = decoded;
          if (decoded !== response) decoded.once('close', () => onLifecycle?.('decoder-closed'));
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (typeof value !== 'string') continue;
            if (encoding !== undefined && (name === 'content-length' || name === 'content-encoding')) {
              continue;
            }
            headers.set(name, value);
          }
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              bodyController = controller;
              decoded.on('data', (chunk: Buffer) => {
                if (!bodySettled) controller.enqueue(new Uint8Array(chunk));
              });
              decoded.once('end', () => {
                if (!response.complete) settleBody('errored', interruptedResponseError('incomplete'));
                else settleBody('closed');
              });
              decoded.once('error', (error: Error) => settleBody('errored', error));
              decoded.once('close', () => {
                if (!bodySettled) settleBody('errored', interruptedResponseError('decoder-close'));
              });
              if (decoded !== response) {
                response.once('error', (error: Error) => settleBody('errored', error));
                response.once('aborted', () => settleBody('errored', interruptedResponseError('aborted')));
                response.once('close', () => {
                  if (!response.complete) settleBody('errored', interruptedResponseError('close'));
                });
              }
            },
            cancel() {
              settleBody('cancelled');
            },
          });

          try {
            const webResponse = new Response(body, { status: response.statusCode ?? 0, headers });
            responseDelivered = true;
            outerSettled = true;
            resolvePromise(webResponse);
          } catch (error) {
            const responseError = error instanceof Error ? error : interruptedResponseError('construction');
            settleBeforeResponse(responseError);
            destroyTransportChain();
          }
        },
      );
      request_.once('close', () => onLifecycle?.('request-closed'));
      request_.on('error', (error) => {
        if (responseDelivered) settleBody('errored', error);
        else settleBeforeResponse(error);
      });
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener('abort', onAbort, { once: true });
      request_.write(init.body);
      request_.end();
    });
}
