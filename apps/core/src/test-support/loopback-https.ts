import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { fileURLToPath } from 'node:url';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { ModelTransport } from '../adapters/cognition-model/openai-compatible-adapter.js';

const FIXTURE_DIR = fileURLToPath(new URL('../../test-fixtures/loopback-https', import.meta.url));

/** The test-only loopback TLS identity (see README.txt in the fixture). */
export function loopbackHttpsCertificate(): { cert: string; key: string } {
  return {
    cert: readFileSync(`${FIXTURE_DIR}/cert.pem`, 'utf8'),
    key: readFileSync(`${FIXTURE_DIR}/key.pem`, 'utf8'),
  };
}

/**
 * A ModelTransport over real loopback TLS (node:https) trusting only the
 * test fixture certificate. Response bodies stream through a real web
 * ReadableStream so byte-cap, slow-body and abort semantics stay real; the
 * caller's signal destroys the underlying socket.
 */
export function loopbackHttpsTransport(): ModelTransport {
  const { cert } = loopbackHttpsCertificate();
  return (url, init) =>
    new Promise<Response>((resolvePromise, rejectPromise) => {
      const request_ = request(
        url,
        {
          method: init.method,
          headers: init.headers,
          ca: cert,
          servername: 'localhost',
        },
        (response) => {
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
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (typeof value !== 'string') continue;
            if (encoding !== undefined && (name === 'content-length' || name === 'content-encoding')) {
              continue;
            }
            headers.set(name, value);
          }
          let closed = false;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              decoded.on('data', (chunk: Buffer) => {
                if (!closed) controller.enqueue(new Uint8Array(chunk));
              });
              decoded.on('end', () => {
                // The byte-cap reader may have cancelled first; closing a
                // cancelled stream is a benign late event, not a crash.
                if (!closed) {
                  closed = true;
                  controller.close();
                }
              });
              decoded.on('error', (error) => {
                if (!closed) {
                  closed = true;
                  controller.error(error);
                }
              });
            },
            cancel() {
              closed = true;
              response.destroy();
            },
          });
          resolvePromise(new Response(body, { status: response.statusCode ?? 0, headers }));
        },
      );
      const onAbort = (): void => {
        request_.destroy(new Error('sapilume-test-transport-abort'));
      };
      if (init.signal.aborted) onAbort();
      else init.signal.addEventListener('abort', onAbort, { once: true });
      request_.on('error', (error) => {
        rejectPromise(error);
      });
      request_.write(init.body);
      request_.end();
    });
}
