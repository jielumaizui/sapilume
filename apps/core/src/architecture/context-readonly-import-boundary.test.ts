import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('loads the Context worker imports without writer, checkpoint or backup owners', () => {
  const entryUrl = new URL('../../dist/modules/context/worker/context-worker-entry.js', import.meta.url).href;
  const script = `
    import { registerHooks } from 'node:module';
    import assert from 'node:assert/strict';
    const loaded = [];
    registerHooks({ load(url, context, next) {
      loaded.push(url);
      const result = next(url, context);
      if (url !== ${JSON.stringify(entryUrl)}) return result;
      const source = String(result.source);
      const boundary = 'const databasePath = process.argv[2];';
      assert.equal(source.split(boundary).length, 2);
      return { ...result, source: source.slice(0, source.indexOf(boundary)) + 'export { openReadonlyDatabase };' };
    } });
    const entry = await import(${JSON.stringify(entryUrl)});
    console.log(JSON.stringify({ loaded, reader: typeof entry.openReadonlyDatabase }));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' })) as {
    loaded: string[];
    reader: string;
  };
  const unrelatedOwners = ['database-platform-policy.js', 'windows-sqlite-database.js', 'macos-sqlite-database.js', 'checkpoint-sqlite-database.js'];
  expect(result.loaded.filter((url) => unrelatedOwners.some((owner) => url.endsWith(`/${owner}`)))).toEqual([]);
  expect(result.reader).toBe('function');
});
