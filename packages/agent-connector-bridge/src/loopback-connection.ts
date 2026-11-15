import { type Socket } from 'node:net';

export interface LoopbackResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body: unknown;
  readonly closesConnection: boolean;
}

/** Bounded HTTP/1.1 framing on the actual owned socket, including in native Bun hosts. */
export function requestOnLoopbackSocket(input: {
  readonly socket: Socket;
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body?: string | undefined;
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number;
  readonly maxResponseBytes: number;
  readonly error: (code: string, message: string) => Error;
}): Promise<LoopbackResponse> {
  return new Promise((resolve, reject) => {
    const { socket, signal, maxResponseBytes, error } = input;
    let buffered = Buffer.alloc(0);
    let status: number | undefined;
    let closesConnection = false;
    let remaining: number | undefined;
    let chunked = false;
    let chunkRemaining: number | undefined;
    let chunkDelimiter = false;
    let total = 0;
    const body: Buffer[] = [];
    let settled = false;
    const cleanup = (): void => {
      socket.off('data', data);
      socket.off('error', failed);
      socket.off('end', ended);
      socket.off('close', ended);
      signal.removeEventListener('abort', aborted);
    };
    const fail = (code: string, message: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error(code, message));
    };
    const failed = (): void => fail('CORE_UNREACHABLE', 'Sapilume core is not reachable');
    const ended = (): void => fail('CORE_RESPONSE_INVALID', 'Core closed an incomplete response');
    const aborted = (): void => fail('CORE_UNREACHABLE', 'Sapilume core request deadline exceeded');
    const complete = (): void => {
      if (performance.now() >= input.deadlineAtMs) {
        aborted();
        return;
      }
      if (buffered.length !== 0) {
        fail('CORE_RESPONSE_INVALID', 'Unexpected bytes after the Core response');
        return;
      }
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(Buffer.concat(body, total).toString('utf8'));
      } catch {
        /* Invalid JSON is rejected by the protocol schema. */
      }
      if (performance.now() >= input.deadlineAtMs) {
        aborted();
        return;
      }
      settled = true;
      cleanup();
      resolve({ ok: status! >= 200 && status! < 300, status: status!, body: parsed, closesConnection });
    };
    const append = (count: number): boolean => {
      if (total + count > maxResponseBytes) {
        fail('CORE_RESPONSE_TOO_LARGE', 'core response exceeded byte limit');
        return false;
      }
      body.push(Buffer.from(buffered.subarray(0, count)));
      total += count;
      buffered = buffered.subarray(count);
      return true;
    };
    const parse = (): void => {
      if (status === undefined) {
        const end = buffered.indexOf('\r\n\r\n');
        if (end < 0) {
          if (buffered.length > 16_384) fail('CORE_RESPONSE_INVALID', 'Core response headers exceed the bound');
          return;
        }
        if (end > 16_384) {
          fail('CORE_RESPONSE_INVALID', 'Core response headers exceed the bound');
          return;
        }
        const lines = buffered.subarray(0, end).toString('latin1').split('\r\n');
        const match = /^HTTP\/1\.1 ([1-5][0-9]{2})(?: .*)?$/u.exec(lines.shift()!);
        if (match === null) {
          fail('CORE_RESPONSE_INVALID', 'Invalid Core HTTP status');
          return;
        }
        status = Number(match[1]);
        const headers = new Map<string, string>();
        for (const line of lines) {
          const field = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\r\n]*)$/u.exec(line);
          if (field === null) {
            fail('CORE_RESPONSE_INVALID', 'Invalid Core HTTP header');
            return;
          }
          const key = field[1]!.toLowerCase();
          if (headers.has(key)) {
            fail('CORE_RESPONSE_INVALID', 'Duplicate Core HTTP header');
            return;
          }
          headers.set(key, field[2]!.trim());
        }
        closesConnection =
          headers
            .get('connection')
            ?.toLowerCase()
            .split(/\s*,\s*/u)
            .includes('close') ?? false;
        const length = headers.get('content-length');
        const transfer = headers.get('transfer-encoding');
        if (transfer !== undefined && (transfer.toLowerCase() !== 'chunked' || length !== undefined)) {
          fail('CORE_RESPONSE_INVALID', 'Ambiguous Core HTTP framing');
          return;
        }
        chunked = transfer !== undefined;
        if (!chunked) {
          if (length === undefined || !/^(0|[1-9][0-9]*)$/u.test(length)) {
            fail('CORE_RESPONSE_INVALID', 'Missing bounded Core HTTP framing');
            return;
          }
          remaining = Number(length);
          if (!Number.isSafeInteger(remaining) || remaining > maxResponseBytes) {
            fail('CORE_RESPONSE_TOO_LARGE', 'core response exceeded byte limit');
            return;
          }
        }
        buffered = buffered.subarray(end + 4);
      }
      if (!chunked) {
        const count = Math.min(remaining!, buffered.length);
        if (!append(count)) return;
        remaining! -= count;
        if (remaining === 0) complete();
        return;
      }
      while (!settled) {
        if (chunkDelimiter) {
          if (buffered.length < 2) return;
          if (buffered.subarray(0, 2).toString() !== '\r\n') {
            fail('CORE_RESPONSE_INVALID', 'Invalid Core chunk delimiter');
            return;
          }
          buffered = buffered.subarray(2);
          chunkDelimiter = false;
          if (chunkRemaining === 0) {
            complete();
            return;
          }
          chunkRemaining = undefined;
        }
        if (chunkRemaining === undefined) {
          const end = buffered.indexOf('\r\n');
          if (end < 0) {
            if (buffered.length > 128) fail('CORE_RESPONSE_INVALID', 'Core chunk header exceeds the bound');
            return;
          }
          const size = buffered.subarray(0, end).toString('ascii');
          if (!/^[0-9a-fA-F]{1,8}$/u.test(size)) {
            fail('CORE_RESPONSE_INVALID', 'Invalid Core chunk length');
            return;
          }
          chunkRemaining = Number.parseInt(size, 16);
          if (total + chunkRemaining > maxResponseBytes) {
            fail('CORE_RESPONSE_TOO_LARGE', 'core response exceeded byte limit');
            return;
          }
          buffered = buffered.subarray(end + 2);
          if (chunkRemaining === 0) {
            chunkDelimiter = true;
            continue;
          }
        }
        const count = Math.min(chunkRemaining, buffered.length);
        if (!append(count)) return;
        chunkRemaining -= count;
        if (chunkRemaining > 0) return;
        // A non-final chunk is followed by CRLF and another size line.
        chunkRemaining = -1;
        chunkDelimiter = true;
      }
    };
    const data = (chunk: Buffer): void => {
      if (performance.now() >= input.deadlineAtMs) {
        aborted();
        return;
      }
      // Incoming chunks are bounded before copying into the retained parser buffer.
      if (buffered.length + chunk.length > maxResponseBytes + 16_388) {
        fail('CORE_RESPONSE_TOO_LARGE', 'core response exceeded byte limit');
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      parse();
    };
    if (signal.aborted || socket.destroyed || performance.now() >= input.deadlineAtMs) {
      failed();
      return;
    }
    if (!/^[A-Z]+$/u.test(input.method) || !/^\/[\x21-\x7e]*$/u.test(input.path)) {
      fail('CORE_RESPONSE_INVALID', 'Invalid Core request target');
      return;
    }
    const headers = Object.entries(input.headers).map(([key, value]) => [key.toLowerCase(), value] as const);
    const length = String(Buffer.byteLength(input.body ?? ''));
    if (
      new Set(headers.map(([key]) => key)).size !== headers.length ||
      headers.some(
        ([key, value]) =>
          !/^[!#$%&'*+.^_`|~0-9a-z-]+$/u.test(key) ||
          /[\r\n\0]/u.test(value) ||
          ['connection', 'transfer-encoding'].includes(key) ||
          (key === 'content-length' && value !== length),
      )
    ) {
      fail('CORE_RESPONSE_INVALID', 'Invalid Core request headers');
      return;
    }
    socket.on('data', data);
    socket.on('error', failed);
    socket.on('end', ended);
    socket.on('close', ended);
    signal.addEventListener('abort', aborted, { once: true });
    const host = headers.find(([key]) => key === 'host')?.[1] ?? `127.0.0.1:${input.port}`;
    if (signal.aborted || socket.destroyed || performance.now() >= input.deadlineAtMs) {
      aborted();
      return;
    }
    socket.write(
      `${input.method} ${input.path} HTTP/1.1\r\nHost: ${host}\r\nConnection: keep-alive\r\nContent-Length: ${length}\r\n${headers
        .filter(([key]) => key !== 'host' && key !== 'content-length')
        .map(([key, value]) => `${key}: ${value}\r\n`)
        .join('')}\r\n${input.body ?? ''}`,
    );
  });
}
