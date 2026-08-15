import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CURRENT_CONNECTOR,
  CURRENT_NEXT_SLICE,
  CURRENT_P2_SLICE,
  CURRENT_STANDING,
  SUPERSEDED_MARKER,
  validateP2Standing,
} from './p2-standing-consistency-lib.mjs';

function validSnapshot() {
  const projected = `standing: ${CURRENT_STANDING}`;
  return {
    manifest: {
      status: {
        current_slice: CURRENT_P2_SLICE,
        next_slice: CURRENT_NEXT_SLICE,
        migration: 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0018_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY',
        connector_contract: CURRENT_CONNECTOR,
        current_product_head: 'abc1234',
      },
    },
    productHead: 'abc123456789',
    migrationIds: Array.from({ length: 18 }, (_, index) => index + 1),
    connectorVersion: 13,
    currentDocuments: {
      readme: projected,
      agents: projected,
      record: `${projected}\n<!-- SAPILUME_POINT_IN_TIME_BEGIN -->P2_01C_WORKTREE_PAUSED<!-- SAPILUME_POINT_IN_TIME_END -->`,
    },
    historicalDocuments: { oldDesign: SUPERSEDED_MARKER },
  };
}

test('accepts one canonical standing projected by current documents', () => {
  assert.deepEqual(validateP2Standing(validSnapshot()), []);
});

test('rejects a document drifted back to migration 0011', () => {
  const snapshot = validSnapshot();
  snapshot.currentDocuments.readme = snapshot.currentDocuments.readme.replace('0018', '0011');
  assert.match(validateP2Standing(snapshot).join('\n'), /does not project the canonical standing/u);
});

test('rejects a manifest that silently starts or invents the next slice', () => {
  const snapshot = validSnapshot();
  snapshot.manifest.status.next_slice = 'P2_02B_IN_PROGRESS';
  assert.match(validateP2Standing(snapshot).join('\n'), /manifest next_slice is stale/u);
});

test('rejects P2-01C pause language outside an explicit point-in-time block', () => {
  const snapshot = validSnapshot();
  snapshot.currentDocuments.agents += '\nP2_01C_WORKTREE_PAUSED';
  assert.match(validateP2Standing(snapshot).join('\n'), /stale current standing/u);
});

test('rejects repository head, migration and historical-marker drift', () => {
  const snapshot = validSnapshot();
  snapshot.productHead = 'different';
  snapshot.migrationIds.pop();
  snapshot.historicalDocuments.oldDesign = 'unmarked';
  assert.deepEqual(validateP2Standing(snapshot), [
    'manifest current_product_head does not match the product repository',
    'active migrations are not the consecutive 0001-0018 range',
    'oldDesign lacks a visible superseded marker',
  ]);
});
