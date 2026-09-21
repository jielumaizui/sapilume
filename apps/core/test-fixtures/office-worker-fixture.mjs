import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, join } from 'node:path';

// Protocol fixture child for OfficeParseWorkerPool tests. The behavior mode is
// the staged input file's UTF-8 content; 'ok' stages real outputs with honest
// digests, every other mode exercises one failure channel.
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const permissionDeniedCodes = new Set(['ERR_ACCESS_DENIED', 'EACCES', 'EPERM']);

export function allowedCapabilityResult() {
  return 'ALLOWED';
}

export function capabilityErrorResult(error) {
  const code = error?.code ?? error?.name ?? 'UNKNOWN';
  return permissionDeniedCodes.has(code) ? 'DENIED' : `UNKNOWN(ERROR:${code})`;
}

export function capabilityTimeoutResult() {
  return 'UNKNOWN(TIMEOUT)';
}

export async function boundedCapabilityResult(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation).then(allowedCapabilityResult, capabilityErrorResult),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(capabilityTimeoutResult()), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

if (process.send !== undefined && process.env.SAPILUME_OFFICE_STAGING_DIR !== undefined) {
  if (process.env.SAPILUME_OFFICE_GENERATION !== undefined) {
    process.send({ kind: 'READY', generation: Number(process.env.SAPILUME_OFFICE_GENERATION) });
  }

  const permissionResult = (operation) => {
    try {
      operation();
      return allowedCapabilityResult();
    } catch (error) {
      return capabilityErrorResult(error);
    }
  };

  const networkPermissionDenied = () => process.permission?.has('net') === false;

  async function tcpResult(port) {
    if (networkPermissionDenied()) return capabilityErrorResult({ code: 'ERR_ACCESS_DENIED' });
    try {
      return await new Promise((resolve) => {
        const socket = createConnection({ host: '127.0.0.1', port });
        let result;
        if (process.platform === 'win32') socket.once('close', () => resolve(result ?? capabilityErrorResult({ code: 'ECONNRESET' })));
        const finish = (observation) => {
          if (process.platform === 'win32') {
            result ??= observation;
            socket.destroy();
          } else {
            resolve(observation);
          }
        };
        socket.once('connect', () => {
          if (process.platform !== 'win32') socket.destroy();
          finish(allowedCapabilityResult());
        });
        socket.setTimeout(250, () => {
          if (process.platform !== 'win32') socket.destroy();
          finish(capabilityTimeoutResult());
        });
        socket.once('error', (error) => {
          finish(capabilityErrorResult(error));
        });
      });
    } catch (error) {
      return capabilityErrorResult(error);
    }
  }

  async function udpResult(port) {
    if (networkPermissionDenied()) return capabilityErrorResult({ code: 'ERR_ACCESS_DENIED' });
    let socket;
    let timer;
    try {
      socket = createSocket('udp4');
      return await new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        socket.once('error', (error) => {
          finish(capabilityErrorResult(error));
        });
        if (process.platform === 'win32') timer = setTimeout(() => finish(capabilityTimeoutResult()), 250);
        socket.send('probe', port, '127.0.0.1', (error) => {
          finish(error ? capabilityErrorResult(error) : allowedCapabilityResult());
        });
      });
    } catch (error) {
      return capabilityErrorResult(error);
    } finally {
      clearTimeout(timer);
      if (socket !== undefined) {
        await new Promise((resolveClose, rejectClose) => {
          try {
            socket.close(resolveClose);
          } catch (error) {
            if (error.code === 'ERR_SOCKET_DGRAM_NOT_RUNNING') resolveClose();
            else rejectClose(error);
          }
        });
      }
    }
  }

  async function tcpListenResult() {
    if (networkPermissionDenied()) return capabilityErrorResult({ code: 'ERR_ACCESS_DENIED' });
    const server = createServer();
    let timer;
    const closeServer = () => {
      if (process.platform === 'win32') {
        return new Promise((resolveClose, rejectClose) => {
          server.close((error) => {
            if (error === undefined || error.code === 'ERR_SERVER_NOT_RUNNING') resolveClose();
            else rejectClose(error);
          });
        });
      }
      try {
        server.close();
      } catch {
        // A denied bind has no listening handle to close.
      }
    };
    try {
      return await new Promise((resolve) => {
        timer = setTimeout(() => {
          if (process.platform !== 'win32') void closeServer();
          resolve(capabilityTimeoutResult());
        }, 250);
        server.once('error', (error) => {
          clearTimeout(timer);
          resolve(capabilityErrorResult(error));
        });
        server.listen(0, '127.0.0.1', () => {
          clearTimeout(timer);
          if (process.platform !== 'win32') void closeServer();
          resolve(allowedCapabilityResult());
        });
      });
    } finally {
      if (process.platform === 'win32') clearTimeout(timer);
      await closeServer();
    }
  }

  function childProcessResult() {
    try {
      const child = spawnSync(process.execPath, ['--version'], { encoding: 'utf8', ...(process.platform === 'win32' ? { timeout: 250 } : {}) });
      if (child.error?.code === 'ETIMEDOUT') return capabilityTimeoutResult();
      if (child.error) return capabilityErrorResult(child.error);
      return allowedCapabilityResult();
    } catch (error) {
      return capabilityErrorResult(error);
    }
  }

  async function dnsResult() {
    if (networkPermissionDenied()) return capabilityErrorResult({ code: 'ERR_ACCESS_DENIED' });
    return boundedCapabilityResult(() => lookup('sapilume-appcontainer-probe.invalid'), 250);
  }

  process.on('message', (request) => {
    const mode = readFileSync(request.inputPath, 'utf8');
    if (mode.startsWith('capability-probe:')) {
      const capability = JSON.parse(Buffer.from(mode.slice('capability-probe:'.length), 'base64url').toString('utf8'));
      const tcpPort = Number(capability.tcpPort);
      const udpPort = Number(capability.udpPort);
      const outsideRoot = String(capability.outsideRoot);
      const repositoryFile = String(capability.repositoryFile);
      const slotDir = dirname(request.inputPath);
      void Promise.all([tcpResult(tcpPort), tcpListenResult(), udpResult(udpPort), dnsResult()]).then(([tcp, tcpListen, udp, dns]) => {
        const read = permissionResult(() => readFileSync(join(outsideRoot, 'outside-secret')));
        const write = permissionResult(() => writeFileSync(join(outsideRoot, 'outside-write'), 'escaped'));
        const symlink = permissionResult(() => readFileSync(join(slotDir, 'outside-link')));
        const junction = permissionResult(() => readFileSync(join(slotDir, 'outside-junction', 'outside-secret')));
        const hardlink = permissionResult(() => readFileSync(join(slotDir, 'outside-hardlink')));
        const repository = permissionResult(() => readFileSync(repositoryFile));
        const child = childProcessResult();
        process.send({
          kind: 'RESULT',
          requestId: request.requestId,
          generation: request.generation,
          outcome: 'INVALID',
          errorCode: 'SOURCE_FILE_IMPORT_INVALID',
          detail: [
            `tcp=${tcp};listen=${tcpListen};udp=${udp};dns=${dns}`,
            `read=${read};write=${write};repository=${repository}`,
            `symlink=${symlink};junction=${junction};hardlink=${hardlink};child=${child}`,
          ].join(';'),
        });
      });
      return;
    }
    if (mode === 'crash') process.exit(42);
    if (mode === 'stop-self') {
      process.kill(process.pid, 'SIGSTOP');
      return;
    }
    if (mode === 'slow') {
      const stopAt = performance.now() + 10_000;
      while (performance.now() < stopAt) {
        // Deliberately occupy the child event loop so only process termination can stop it.
      }
      return;
    }
    if (mode === 'malformed') {
      process.send({ kind: 'RESULT', requestId: request.requestId, outcome: 'PARSED' });
      return;
    }
    if (mode === 'oversize') {
      process.send({ padding: 'x'.repeat(70 * 1024) });
      return;
    }
    if (mode === 'tampered') {
      writeFileSync(request.outputPath, Buffer.from('tampered canonical', 'utf8'));
      writeFileSync(request.locatorPath, Buffer.from('{"format":"docx","paragraph":1}', 'utf8'));
      process.send({
        kind: 'RESULT',
        requestId: request.requestId,
        generation: request.generation,
        outcome: 'PARSED',
        canonicalSha256: '0'.repeat(64),
        canonicalByteLength: 18,
        locatorSha256: '0'.repeat(64),
        locatorCount: 1,
        warnings: [],
      });
      return;
    }
    if (mode === 'oversize-output') {
      writeFileSync(request.outputPath, '');
      truncateSync(request.outputPath, 64 * 1024 * 1024 + 1);
      const locators = Buffer.from('{"format":"docx","paragraph":1}', 'utf8');
      writeFileSync(request.locatorPath, locators);
      process.send({
        kind: 'RESULT',
        requestId: request.requestId,
        generation: request.generation,
        outcome: 'PARSED',
        canonicalSha256: sha256(Buffer.from('x')),
        canonicalByteLength: 1,
        locatorSha256: sha256(locators),
        locatorCount: 1,
        warnings: [],
      });
      return;
    }
    if (mode === 'oversize-locators') {
      const canonical = Buffer.from('fixture canonical text', 'utf8');
      writeFileSync(request.outputPath, canonical);
      writeFileSync(request.locatorPath, '');
      truncateSync(request.locatorPath, 64 * 1024 * 1024 + 1);
      process.send({
        kind: 'RESULT',
        requestId: request.requestId,
        generation: request.generation,
        outcome: 'PARSED',
        canonicalSha256: sha256(canonical),
        canonicalByteLength: canonical.byteLength,
        locatorSha256: sha256(Buffer.from('x')),
        locatorCount: 1,
        warnings: [],
      });
      return;
    }
    if (mode === 'bad-locators') {
      // Honest digests over deliberately broken JSONL: the main side must fail
      // closed on the parse, not leak a raw SyntaxError.
      const canonical = Buffer.from('fixture canonical text', 'utf8');
      const locators = Buffer.from('{not json', 'utf8');
      writeFileSync(request.outputPath, canonical);
      writeFileSync(request.locatorPath, locators);
      process.send({
        kind: 'RESULT',
        requestId: request.requestId,
        generation: request.generation,
        outcome: 'PARSED',
        canonicalSha256: sha256(canonical),
        canonicalByteLength: canonical.byteLength,
        locatorSha256: sha256(locators),
        locatorCount: 1,
        warnings: [],
      });
      return;
    }
    if (mode === 'invalid') {
      process.send({
        kind: 'RESULT',
        requestId: request.requestId,
        generation: request.generation,
        outcome: 'INVALID',
        errorCode: 'SOURCE_FILE_IMPORT_INVALID',
        detail: 'fixture invalid',
      });
      return;
    }
    if (mode === 'no-text-layer') {
      process.send({
        kind: 'RESULT',
        requestId: request.requestId,
        generation: request.generation,
        outcome: 'UNSUPPORTED',
        errorCode: 'SOURCE_FILE_NO_TEXT_LAYER',
      });
      return;
    }

    const canonical = Buffer.from('fixture canonical text', 'utf8');
    const locators = Buffer.from('{"format":"docx","paragraph":1}', 'utf8');
    writeFileSync(request.outputPath, canonical);
    writeFileSync(request.locatorPath, locators);
    process.send({
      kind: 'RESULT',
      requestId: request.requestId,
      generation: request.generation,
      outcome: 'PARSED',
      canonicalSha256: sha256(canonical),
      canonicalByteLength: canonical.byteLength,
      locatorSha256: sha256(locators),
      locatorCount: 1,
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });
}
