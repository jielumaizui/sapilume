import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const benchmarkSource = readFileSync(new URL('./p2-portable-performance.mjs', import.meta.url), 'utf8');

test('measures the host platform owners and waits for operation cleanup', () => {
  assert.match(benchmarkSource, /import\('\.\.\/apps\/core\/dist\/composition\/core-runtime-platform-policy\.js'\)/u);
  assert.match(
    benchmarkSource,
    /runtimePlatformPolicy = owners\.coreRuntimePlatformPolicyFor\(process\.platform === 'win32' \? 'windows' : process\.platform\)/u,
  );
  assert.match(benchmarkSource, /database = runtimePlatformPolicy\.database\.openDatabase\(/u);
  assert.match(benchmarkSource, /if \(process\.platform === 'win32'\) runtimePlatformPolicy\.startDatabasePublication\(database\)/u);
  assert.match(benchmarkSource, /import\('\.\.\/apps\/core\/dist\/composition\/portable-archive-crypto-policy\.js'\)/u);
  assert.match(benchmarkSource, /cryptoPolicy: owners\.createPortableArchiveCryptoPolicy\(\)/u);
  assert.match(benchmarkSource, /platformPolicy: runtimePlatformPolicy\.portableArchive/u);
  assert.match(benchmarkSource, /runtimePlatformPolicy\.retireUncomposedStartup\(database, \{ release: \(\) => undefined \}, null\)/u);
  assert.match(benchmarkSource, /const cancelled = await coordinator\.cancel\(/u);
});
