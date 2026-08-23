import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SUPERSEDED_MARKER,
  canonicalStandingFromManifest,
  validateRestoreSchemaClassification,
  validateP2Standing,
  validateWindowsValidationTopology,
} from './p2-standing-consistency-lib.mjs';

function validSnapshot({ slice = 'P2_04D_IMPLEMENTED', migrationMax = 26, connector = 13 } = {}) {
  const migrationSuffix = String(migrationMax).padStart(4, '0');
  const status = {
    phase: `${slice}_NEXT_SLICE_NOT_STARTED`,
    product_source: `${slice}_VISUAL_SIGNOFF_PENDING`,
    current_slice: slice,
    next_slice: 'NEXT_SLICE_NOT_STARTED',
    migration: `SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_${migrationSuffix}_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY`,
    connector_contract: `CONNECTOR_V${connector}`,
    current_product_head: 'abc1234',
  };
  const projected = `> 当前执行投影：\`${canonicalStandingFromManifest(status)}\``;
  return {
    manifest: { status },
    productHead: 'abc123456789',
    migrationIds: Array.from({ length: migrationMax }, (_, index) => index + 1),
    connectorVersion: connector,
    connectorRuntime: {
      sharedContract: 'AGENT_CONNECTOR_CONTRACT_VERSION',
      genericRoutes: "'/internal/v2/connector/events'",
      codexHook: '@sapilume/agent-connector-bridge/core-client client.event(',
      claudeCodeHook: '@sapilume/agent-connector-bridge/core-client client.event(',
    },
    currentDocuments: {
      readme: projected,
      agents: projected,
      record: `${projected}\n<!-- SAPILUME_POINT_IN_TIME_BEGIN -->P2_01C_WORKTREE_PAUSED<!-- SAPILUME_POINT_IN_TIME_END -->`,
    },
    historicalDocuments: { oldDesign: SUPERSEDED_MARKER },
  };
}

function reliabilityStatus({ currentSlice = 'P2_06C_PORTABLE_ARCHIVE_EXPORT_IN_PROGRESS', nextSlice = 'P2_06E_INSTALLATION_LIFECYCLE_NOT_STARTED' } = {}) {
  return {
    phase: `${currentSlice}_PROJECTED`,
    product_source: `${currentSlice}_PROJECTED`,
    current_slice: currentSlice,
    next_slice: nextSlice,
    migration: 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0028_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY',
    connector_contract: 'CONNECTOR_V14',
    current_product_head: 'abc1234',
    p2_06_reliability: {
      testedProductCommit: null,
      closureProductCommit: null,
      local_slice_status: {
        A: 'CLOSED',
        B: 'LOCAL_VERIFIED',
        C: 'IN_PROGRESS',
        D: 'NOT_STARTED',
        E: 'NOT_STARTED',
        F: 'NOT_STARTED',
        G: 'NOT_STARTED',
        H: 'NOT_STARTED',
        I: 'NOT_STARTED',
      },
    },
  };
}

function reliabilitySnapshot(status = reliabilityStatus()) {
  const projected = `> 当前执行投影：\`${canonicalStandingFromManifest(status)}\``;
  return {
    manifest: { status },
    productHead: 'abc123456789',
    migrationIds: Array.from({ length: 28 }, (_, index) => index + 1),
    connectorVersion: 14,
    connectorRuntime: {
      sharedContract: 'AGENT_CONNECTOR_CONTRACT_VERSION',
      genericRoutes: "'/internal/v2/connector/events'",
      codexHook: '@sapilume/agent-connector-bridge/core-client client.event(',
      claudeCodeHook: '@sapilume/agent-connector-bridge/core-client client.event(',
    },
    currentDocuments: { current: projected },
    historicalDocuments: { oldDesign: SUPERSEDED_MARKER },
  };
}

test('accepts one canonical standing projected by current documents', () => {
  assert.deepEqual(validateP2Standing(validSnapshot()), []);
});

test('binds each portable restore schema category to the exact design registry copy', () => {
  const digest = 'a'.repeat(64);
  const objects = [
    ['sl_schema_metadata', 'SEED_FROM_CURRENT_BUILD'],
    ['uc_users', 'TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE'],
    ['se_sources', 'RESTORE'],
    ['cg_operations', 'BLOCK_IF_NONEMPTY'],
    ['app_cognition_fts', 'REBUILD'],
    ['app_web_sessions', 'DISCARD_AS_DEVICE_LOCAL'],
  ].map(([objectName, category]) => ({ objectName, category }));
  const design = [
    '`SEED_FROM_CURRENT_BUILD` exact objects： `sl_schema_metadata`',
    '`TARGET_EPHEMERAL_BOOTSTRAP` exact object `uc_users`',
    '`RESTORE` exact objects： `se_sources`',
    '`BLOCK_IF_NONEMPTY` exact objects `cg_operations`',
    '`REBUILD` exact objects `app_cognition_fts`',
    '`DISCARD_AS_DEVICE_LOCAL` exact objects `app_web_sessions`',
    '当前最终schema没有view',
  ].join('\n');
  const binding = {
    expectedSha256: digest,
    sha256: digest,
    registry: { schema: 'P2_RESTORE_SCHEMA_CLASSIFICATION_V1', schemaVersion: 31, objects },
    design,
  };
  assert.deepEqual(validateRestoreSchemaClassification(binding), []);
  binding.registry.objects[2].category = 'REBUILD';
  assert.match(validateRestoreSchemaClassification(binding).join('\n'), /REBUILD missing se_sources/u);
  binding.sha256 = 'b'.repeat(64);
  assert.match(validateRestoreSchemaClassification(binding).join('\n'), /digest drifted/u);
});

test('derives the C-in-progress summary from the reliability matrix and rejects a hand-edited summary', () => {
  const status = reliabilityStatus({
    currentSlice: 'P2_06C_PORTABLE_ARCHIVE_EXPORT_LOCAL_VERIFIED',
  });
  const snapshot = reliabilitySnapshot(status);

  assert.equal(
    canonicalStandingFromManifest(status),
    'P2_06C_PORTABLE_ARCHIVE_EXPORT_IN_PROGRESS / P2_06E_INSTALLATION_LIFECYCLE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14',
  );
  assert.match(validateP2Standing(snapshot).join('\n'), /manifest current_slice does not project the reliability matrix/u);
});

test('accepts the product-qualified current projection used by the C—I design documents', () => {
  const status = reliabilityStatus();
  const snapshot = reliabilitySnapshot(status);
  snapshot.currentDocuments.current = `> 当前产品执行投影：\`${canonicalStandingFromManifest(status)}\``;

  assert.deepEqual(validateP2Standing(snapshot), []);
});

test('rejects a document drifted back to migration 0011', () => {
  const snapshot = validSnapshot();
  snapshot.currentDocuments.readme = snapshot.currentDocuments.readme.replace('0026', '0011');
  assert.match(validateP2Standing(snapshot).join('\n'), /does not project the canonical standing from its current projection/u);
});

test('rejects a stale current projection even when a later historical section contains the canonical standing', () => {
  const snapshot = validSnapshot({
    slice: 'P2_05_CURRENT_AGENT_CATALOG_CLEANUP_CLOSED',
    migrationMax: 28,
    connector: 14,
  });
  const canonical = canonicalStandingFromManifest(snapshot.manifest.status);
  snapshot.currentDocuments.record = [
    '> 当前 standing：`P2_05F_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`',
    `standing：\`${canonical}\``,
  ].join('\n');
  assert.match(validateP2Standing(snapshot).join('\n'), /record does not project the canonical standing from its current projection/u);
});

test('rejects any later conflicting projection in an active document', () => {
  const snapshot = validSnapshot();
  snapshot.currentDocuments.record += '\n> 当前执行投影：`P2_05F_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0026 / CONNECTOR_V13`';
  assert.match(validateP2Standing(snapshot).join('\n'), /record does not project the canonical standing from its current projection/u);
});

test('ignores conflicting projections only inside an explicit point-in-time block', () => {
  const snapshot = validSnapshot();
  snapshot.currentDocuments.record += [
    '\n<!-- SAPILUME_POINT_IN_TIME_BEGIN -->',
    '> 当前执行投影：`P2_05F_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0026 / CONNECTOR_V13`',
    '<!-- SAPILUME_POINT_IN_TIME_END -->',
  ].join('\n');
  assert.deepEqual(validateP2Standing(snapshot), []);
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
    'active migrations are not the consecutive 0001-0026 range',
    'oldDesign lacks a visible superseded marker',
  ]);
});

test('derives a future standing from the manifest without another per-slice owner', () => {
  assert.deepEqual(validateP2Standing(validSnapshot({ slice: 'P2_05B_IMPLEMENTED', migrationMax: 28, connector: 14 })), []);
});

test('rejects manifest projections and runtime contracts that disagree with the canonical fields', () => {
  const snapshot = validSnapshot();
  snapshot.manifest.status.phase = 'P2_04C_IMPLEMENTED_NEXT_SLICE_NOT_STARTED';
  snapshot.manifest.status.product_source = 'P2_04C_IMPLEMENTED';
  snapshot.connectorVersion = 12;
  assert.deepEqual(validateP2Standing(snapshot), [
    'manifest phase does not project current_slice',
    'manifest product_source does not project current_slice',
    'canonical connector contract does not match the product repository',
  ]);
});

test('rejects a vNext contract that leaves either producer or a v13 path behind', () => {
  const snapshot = validSnapshot({ slice: 'P2_05B_IMPLEMENTED', migrationMax: 28, connector: 14 });
  snapshot.connectorRuntime.claudeCodeHook = "@sapilume/agent-connector-bridge/core-client '/internal/v1/connector/events'";
  assert.match(validateP2Standing(snapshot).join('\n'), /vNext runtime is incomplete/u);
});

test('accepts only the x64 preflight plus seven-x64 Windows validation denominator', () => {
  const pending = () => ({
    status: 'PENDING',
    fullCommit: null,
    runId: null,
    runUrl: null,
    jobId: null,
    runnerImage: null,
    artifactHash: null,
    receiptPath: null,
    receiptDigest: null,
  });
  const reliability = {
    windows_support_policy: {
      x64: 'FORMAL_SUPPORT',
      arm64: 'NOT_SUPPORTED',
      arm64AgentSuiteCertification: 'NOT_APPLICABLE',
      arm64PhysicalEvidence: 'NOT_APPLICABLE',
      productCiSync: 'PENDING',
    },
    windows_remote_evidence: {
      orchestratorWorkflowId: 'p2-windows-validation',
      shared_preflight: {
        workflowId: 'p2-windows-shared-preflight',
        x64: pending(),
      },
      full_x64_suites: Object.fromEntries(
        ['claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode'].map((suite) => [`p2-${suite}-windows`, { x64: pending() }]),
      ),
    },
  };

  assert.deepEqual(validateWindowsValidationTopology(reliability), []);
  reliability.windows_remote_evidence.legacy_cells = [];
  assert.match(validateWindowsValidationTopology(reliability).join('\n'), /exactly orchestrator, shared preflight and x64 suites/u);
  delete reliability.windows_remote_evidence.legacy_cells;
  reliability.windows_remote_evidence.full_x64_suites['p2-codex-windows'].x64 = { status: 'PENDING' };
  assert.match(validateWindowsValidationTopology(reliability).join('\n'), /malformed remote evidence cell/u);
  reliability.windows_remote_evidence.full_x64_suites['p2-codex-windows'].x64 = pending();
  reliability.windows_remote_evidence.full_x64_suites['p2-codex-windows'].arm64 = pending();
  assert.match(validateWindowsValidationTopology(reliability).join('\n'), /exactly one x64 cell/u);
  delete reliability.windows_remote_evidence.full_x64_suites['p2-codex-windows'].arm64;
  reliability.windows_remote_evidence.shared_preflight.arm64 = pending();
  assert.match(validateWindowsValidationTopology(reliability).join('\n'), /exactly the x64 cell/u);
  delete reliability.windows_remote_evidence.shared_preflight.arm64;
  reliability.windows_support_policy.arm64 = 'COMPATIBILITY_PREVIEW';
  assert.match(validateWindowsValidationTopology(reliability).join('\n'), /ARM64 support exclusion drifted/u);
});

test('rejects the retired contract specifier without rejecting the canonical v14 contract name', () => {
  const snapshot = validSnapshot({ slice: 'P2_05B_IMPLEMENTED', migrationMax: 28, connector: 14 });
  snapshot.connectorRuntime.codexHook = '@sapilume/contracts/connector-contract client.event(';
  assert.match(validateP2Standing(snapshot).join('\n'), /vNext runtime is incomplete/u);
});
