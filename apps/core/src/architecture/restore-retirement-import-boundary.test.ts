import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('loads restore retirement without constructing the Evolution learning and evaluation graph', () => {
  const ownerUrl = new URL('../../dist/adapters/sqlite/evolution-repository-recovery.js', import.meta.url).href;
  const script = `
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({ load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    } });
    const owner = await import(${JSON.stringify(ownerUrl)});
    console.log(JSON.stringify({ loaded, retirement: typeof owner.retireEvolutionForRestore }));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' })) as {
    loaded: string[];
    retirement: string;
  };
  const unrelatedOwners = ['evolution-repository-learning-method.js', 'evolution-repository-capability.js', 'capability-evaluation-protocol.js'];
  expect(result.loaded.filter((url) => unrelatedOwners.some((owner) => url.endsWith(`/${owner}`)))).toEqual([]);
  expect(result.retirement).toBe('function');
});
