import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// Protocol fixture child for OfficeParseWorkerPool tests. The behavior mode is
// the staged input file's UTF-8 content; 'ok' stages real outputs with honest
// digests, every other mode exercises one failure channel.
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

process.on('message', (request) => {
  const mode = readFileSync(request.inputPath, 'utf8');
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
