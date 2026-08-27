import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { createSocket } from 'node:dgram';
import { readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, join } from 'node:path';

// Protocol fixture child for OfficeParseWorkerPool tests. The behavior mode is
// the staged input file's UTF-8 content; 'ok' stages real outputs with honest
// digests, every other mode exercises one failure channel.
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isPermissionDenied = (error) => ['ERR_ACCESS_DENIED', 'EACCES', 'EPERM'].includes(error?.code);
process.send?.({ kind: 'READY', generation: Number(process.env.SAPILUME_OFFICE_GENERATION) });

const permissionResult = (operation) => {
  try {
    operation();
    return 'allowed';
  } catch (error) {
    return isPermissionDenied(error) ? 'denied' : `error:${error?.code ?? error?.name}`;
  }
};

async function tcpResult(port) {
  try {
    return await new Promise((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve('allowed');
      });
      socket.setTimeout(250, () => {
        socket.destroy();
        resolve('denied');
      });
      socket.once('error', (error) => {
        resolve(isPermissionDenied(error) || error?.code === 'ETIMEDOUT' ? 'denied' : `error:${error?.code}`);
      });
    });
  } catch (error) {
    return isPermissionDenied(error) ? 'denied' : `error:${error?.code ?? error?.name}`;
  }
}

async function udpResult(port) {
  let socket;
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
        finish(isPermissionDenied(error) ? 'denied' : `error:${error?.code}`);
      });
      socket.send('probe', port, '127.0.0.1', (error) => {
        finish(isPermissionDenied(error) ? 'denied' : error ? `error:${error.code}` : 'allowed');
      });
    });
  } catch (error) {
    return isPermissionDenied(error) ? 'denied' : `error:${error?.code ?? error?.name}`;
  } finally {
    socket?.close();
  }
}

async function tcpListenResult() {
  const server = createServer();
  const closeServer = () => {
    try {
      server.close();
    } catch {
      // A denied bind has no listening handle to close.
    }
  };
  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        closeServer();
        resolve('denied');
      }, 250);
      server.once('error', (error) => {
        clearTimeout(timer);
        resolve(isPermissionDenied(error) ? 'denied' : `error:${error?.code}`);
      });
      server.listen(0, '127.0.0.1', () => {
        clearTimeout(timer);
        closeServer();
        resolve('allowed');
      });
    });
  } finally {
    closeServer();
  }
}

function childProcessResult() {
  try {
    const child = spawnSync(process.execPath, ['--version'], { encoding: 'utf8' });
    if (child.error) return isPermissionDenied(child.error) ? 'denied' : `error:${child.error.code}`;
    return 'allowed';
  } catch (error) {
    return isPermissionDenied(error) ? 'denied' : `error:${error?.code ?? error?.name}`;
  }
}

async function dnsResult() {
  return Promise.race([
    lookup('sapilume-appcontainer-probe.invalid').then(
      () => 'allowed',
      (error) => (isPermissionDenied(error) ? 'denied' : `error:${error?.code ?? error?.name}`),
    ),
    new Promise((resolve) => setTimeout(() => resolve('denied'), 250)),
  ]);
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
