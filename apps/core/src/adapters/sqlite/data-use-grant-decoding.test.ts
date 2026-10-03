import { expect, it, vi } from 'vitest';
import { canonicalDataUseScopeJson, exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SqliteDataUseGrantRepository } from './data-use-grant-repository.js';
import type { SqliteDatabase } from './database.js';

function grantReader() {
  const row = {
    permission_id: 'grant',
    use_kind: 'CONTEXT_DELIVERY',
    user_id: 'user',
    scope_json: canonicalDataUseScopeJson(exactDataUseScope({ agent: 'agent-1' })),
    state: 'granted',
    generation: 1,
    retention_policy: 'KEEP_UNTIL_USER_DELETES',
    created_at_ms: 1,
    updated_at_ms: 1,
  };
  let present = true;
  const get = vi.fn(() => (present ? { ...row } : undefined));
  class Repository extends SqliteDataUseGrantRepository {}
  const repository = new Repository({ get } as unknown as SqliteDatabase, {} as ReadModelStore);
  return {
    row,
    get,
    repository,
    remove: () => {
      present = false;
    },
  };
}

it('reads current grant facts after decoding and keeps returned scopes independent', () => {
  const { row, get, repository, remove } = grantReader();
  const first = repository.findGrantById('grant')!;
  first.scope.agent = { mode: 'EXACT', value: 'caller-mutation' };
  expect(repository.findGrantById('grant')?.scope.agent).toEqual({ mode: 'EXACT', value: 'agent-1' });
  expect(get).toHaveBeenCalledTimes(2);
  row.scope_json = canonicalDataUseScopeJson(exactDataUseScope({ agent: 'agent-2' }));
  expect(repository.findGrantById('grant')?.scope.agent).toEqual({ mode: 'EXACT', value: 'agent-2' });
  row.user_id = 'different-user';
  row.created_at_ms = 2;
  expect(repository.findGrantById('grant')).toMatchObject({ userId: 'different-user', createdAtMs: 2 });
  row.state = 'revoked';
  row.generation = 2;
  row.updated_at_ms = 3;
  expect(repository.findGrantById('grant')).toMatchObject({ state: 'revoked', generation: 2, updatedAtMs: 3 });
  remove();
  expect(repository.findGrantById('grant')).toBeNull();
});

it.each([
  ['use_kind', 'INVALID'],
  ['user_id', ''],
  ['retention_policy', 'INVALID'],
  ['created_at_ms', -1],
  ['updated_at_ms', -1],
] as const)('rejects a changed invalid %s after an earlier decoded read', (field, value) => {
  const { row, repository } = grantReader();
  expect(repository.findGrantById('grant')).not.toBeNull();
  Object.assign(row, { [field]: value });
  expect(() => repository.findGrantById('grant')).toThrow();
});

it('rejects newly corrupt scope and grant fields after an earlier valid read', () => {
  const { row, repository } = grantReader();
  expect(repository.findGrantById('grant')).not.toBeNull();
  const validScope = row.scope_json;
  row.scope_json = JSON.stringify({ ...exactDataUseScope({ agent: 'agent-1' }), agent: { mode: 'ANY', value: 'hidden-agent' } });
  expect(() => repository.findGrantById('grant')).toThrow();
  row.scope_json = validScope;
  row.generation = 0;
  expect(() => repository.findGrantById('grant')).toThrow();
  row.generation = 1;
  expect(repository.findGrantById('grant')).toMatchObject({ generation: 1 });
});
