import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const benchmarkSource = readFileSync(new URL('./p2-portable-performance.mjs', import.meta.url), 'utf8');

test('measures the host crypto owner and waits for operation cleanup', () => {
  assert.match(benchmarkSource, /import\('\.\.\/apps\/core\/dist\/composition\/portable-archive-crypto-policy\.js'\)/u);
  assert.match(benchmarkSource, /cryptoPolicy: owners\.createPortableArchiveCryptoPolicy\(\)/u);
  assert.match(benchmarkSource, /const cancelled = await coordinator\.cancel\(/u);
});
