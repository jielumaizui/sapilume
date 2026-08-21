import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeRepository } from './p1-global-invariants-lib.mjs';
import { failures, fixture } from './p1-global-invariants-test-support.mjs';

test('global mode requires zero Project, SCC, GET repair, legacy, inheritance, large files and dist dependencies', () => {
  const files = fixture();
  for (const path of Object.keys(files)) if (path.startsWith('db/migrations/')) delete files[path];
  files['db/global-migrations/0001_global.sql'] = [
    '-- sapilume-global-v1',
    'CREATE TABLE IF NOT EXISTS sl_schema_metadata (schema_family TEXT);',
    'CREATE TABLE IF NOT EXISTS sl_schema_migrations (version INTEGER);',
  ].join('\n');
  files['apps/core/src/a.ts'] = "import { b } from './b.js';\nexport const projectId = 'p';\n";
  files['apps/core/src/b.ts'] = "import { a } from './a.js';\nexport const b = a;\n";
  files['apps/core/src/modules/cognition/new.ts'] =
    "export class CognitionNew extends CognitionOld {}\nexport const x = synchronizeForRead(1);\nexport const y = 'LEGACY_PROJECT';\n";
  files['apps/core/src/huge.ts'] = 'export const line = 1;\n'.repeat(801);
  files['packages/agent-connector-bridge/native/huge.cc'] = 'int line = 1;\n'.repeat(801);
  files['vitest.workspace-source-aliases.ts'] = '';
  const text = failures(files).join('\n');
  for (const expected of ['Project', 'SCC', 'read repair', 'legacy', 'inheritance', '800 lines', 'workspace dist']) {
    assert.match(text, new RegExp(expected));
  }
  assert.deepEqual(
    analyzeRepository(files).largeFiles.filter(({ path }) => path.endsWith('.cc')),
    [{ path: 'packages/agent-connector-bridge/native/huge.cc', lines: 801 }],
  );
});

test('global mode rejects a family without metadata and checksum ledger tables', () => {
  const files = fixture();
  for (const path of Object.keys(files)) if (path.startsWith('db/migrations/')) delete files[path];
  files['db/global-migrations/0001_global.sql'] = 'SELECT 1;\n';
  assert.match(failures(files).join('\n'), /checksum ledger metadata/);
});
