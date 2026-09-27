import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { validateP206IClosurePredicateV3 } from './p2-standing-closure-predicate-v3.mjs';
import {
  canonicalStandingFromManifest,
  currentStandingBlock,
  isFirstParentAncestor,
  p5Summary,
  SUPERSEDED_MARKER,
  validateP2Standing,
  validateRestoreSchemaClassification,
  validateWindowsValidationTopology,
} from './p2-standing-consistency-lib.mjs';

const REMOTE_WORKFLOWS = [
  'p2-windows-shared-preflight',
  'p2-claude-code-windows',
  'p2-cline-windows',
  'p2-codex-windows',
  'p2-core-lifecycle-windows',
  'p2-hermes-windows',
  'p2-openclaw-windows',
  'p2-opencode-windows',
];

function p3StandingDocument(status) {
  return [
    `> 当前执行投影：\`${canonicalStandingFromManifest(status)}\``,
    '<!-- SAPILUME_CURRENT_STANDING_BEGIN -->',
    JSON.stringify(currentStandingBlock(status)),
    '<!-- SAPILUME_CURRENT_STANDING_END -->',
  ].join('\n');
}

function canonicalScj1(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalScj1).join(',')}]`;
  return `{${Object.keys(value)
    .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    .map((key) => `${JSON.stringify(key)}:${canonicalScj1(value[key])}`)
    .join(',')}}`;
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function putRaw(files, path, source) {
  const bytes = Buffer.from(source);
  files.set(path, bytes);
  return { path, bytes: bytes.length, sha256: digest(bytes) };
}

function putScj1(files, path, body) {
  const bytes = Buffer.from(canonicalScj1(body));
  files.set(path, bytes);
  return { path, digest: digest(bytes), bytes };
}

function closedReliabilityFixture(files, testedCommit) {
  const runId = '123456';
  const cells = REMOTE_WORKFLOWS.map((workflowId, index) => {
    const artifactRef = putRaw(files, `04-P2执行证据/P2-06I/test/${workflowId}.artifact`, `${workflowId}-artifact`);
    const jobId = String(7000 + index);
    const receipt = {
      schema: 'WINDOWS_REMOTE_CELL_RECEIPT_V1',
      workflowId,
      matrixArch: 'x64',
      fullCommit: testedCommit,
      runId,
      runUrl: `https://github.com/example/sapilume/actions/runs/${runId}/job/${jobId}`,
      jobId,
      runnerImage: 'windows-2025',
      runnerOs: 'Windows',
      runnerArch: 'x64',
      nodeVersion: '24.19.0',
      pnpmVersion: '10.30.3',
      startedAtMs: index === 0 ? 10 : 30 + index,
      endedAtMs: index === 0 ? 20 : 40 + index,
      result: 'PASSED',
      artifactName: `${workflowId}-x64`,
      artifactRef,
      retentionDays: 7,
    };
    const receiptPath = `04-P2执行证据/P2-06I/test/${workflowId}.receipt.scj1.json`;
    const stored = putScj1(files, receiptPath, receipt);
    return {
      workflowId,
      receipt,
      cell: {
        status: 'PASSED',
        fullCommit: testedCommit,
        runId,
        runUrl: receipt.runUrl,
        jobId,
        runnerImage: receipt.runnerImage,
        artifactHash: artifactRef.sha256,
        receiptPath,
        receiptDigest: stored.digest,
      },
    };
  });
  const proofRef = putRaw(files, '04-P2执行证据/P2-06I/test/windows-11-proof.txt', 'physical-proof');
  const coverage = Object.fromEntries(
    ['lifecycle', 'portable', 'upgrade', 'diagnostics', 'ui'].map((key) => [key, { status: 'PASSED', evidenceRefs: [proofRef] }]),
  );
  coverage.cleanup = { status: 'PASSED', evidenceRefs: [proofRef], residuals: [] };
  const physicalBody = {
    schema: 'WINDOWS_PHYSICAL_CELL_EVIDENCE_V1',
    cellId: 'windows_11_x64',
    fullCommit: testedCommit,
    machineId: 'fixture-machine-11',
    osVersion: 'WINDOWS_11',
    osBuild: '26100.4946',
    arch: 'x64',
    roots: {
      installationRoot: 'C:\\SapilumeValidation\\run-123\\install',
      tempRoot: 'C:\\SapilumeValidation\\run-123\\temp',
      agentFixtureRoots: ['C:\\SapilumeValidation\\run-123\\agents'],
    },
    taskSchedulerPath: '\\SapilumeValidation\\run-123',
    credentialPrefix: 'sapilume-validation-run-123',
    startedAtMs: 100,
    endedAtMs: 200,
    result: 'PASSED',
    coverage,
  };
  const physicalPath = '04-P2执行证据/P2-06I/test/windows-11.physical.scj1.json';
  const physicalStored = putScj1(files, physicalPath, physicalBody);
  const findingsBody = { schema: 'WINDOWS_FINDINGS_INDEX_V1', testedProductCommit: testedCommit, entries: [] };
  const findingsPath = '04-P2执行证据/P2-06I/test/windows-findings.scj1.json';
  const findingsStored = putScj1(files, findingsPath, findingsBody);
  const emptyCounts = Object.fromEntries(
    ['NEW', 'CONFIRMED', 'LOCAL_FIX_COMMITTED', 'GITHUB_REPUBLISHED', 'RETEST_FAILED', 'VERIFIED_FIXED', 'NOT_REPRODUCIBLE_WITH_EVIDENCE'].map((status) => [
      status,
      0,
    ]),
  );
  return {
    candidateProductCommit: testedCommit,
    testedProductCommit: testedCommit,
    closureProductCommit: 'b'.repeat(40),
    local_slice_status: {
      A: 'CLOSED',
      B: 'LOCAL_VERIFIED',
      C: 'LOCAL_VERIFIED',
      D: 'LOCAL_VERIFIED',
      E: 'LOCAL_VERIFIED',
      F: 'LOCAL_VERIFIED',
      G: 'LOCAL_VERIFIED',
      H: 'LOCAL_VERIFIED',
      I: 'LOCAL_VERIFIED',
    },
    restoreSchemaClassificationSha256: 'd'.repeat(64),
    windows_remote_evidence: {
      orchestratorWorkflowId: 'p2-windows-validation',
      shared_preflight: { workflowId: REMOTE_WORKFLOWS[0], x64: cells[0].cell },
      full_x64_suites: Object.fromEntries(cells.slice(1).map(({ workflowId, cell }) => [workflowId, { x64: cell }])),
    },
    windows_support_policy: {
      x64: 'FORMAL_SUPPORT',
      arm64: 'NOT_SUPPORTED',
      arm64AgentSuiteCertification: 'NOT_APPLICABLE',
      arm64PhysicalEvidence: 'NOT_APPLICABLE',
      productCiSync: 'LOCAL_VERIFIED',
    },
    windows_physical_evidence: {
      windows_10_x64: {
        status: 'UNAVAILABLE',
        fullCommit: null,
        evidencePath: null,
        evidenceDigest: null,
        coverage: Object.fromEntries(['lifecycle', 'portable', 'upgrade', 'diagnostics', 'ui', 'cleanup'].map((key) => [key, 'NOT_RUN'])),
      },
      windows_11_x64: {
        status: 'PASSED',
        fullCommit: testedCommit,
        evidencePath: physicalPath,
        evidenceDigest: physicalStored.digest,
        coverage: Object.fromEntries(['lifecycle', 'portable', 'upgrade', 'diagnostics', 'ui', 'cleanup'].map((key) => [key, 'PASSED'])),
      },
    },
    windows_findings: { indexPath: findingsPath, indexDigest: findingsStored.digest, statusCounts: emptyCounts },
    release_boundary: {
      production_trust_signing: 'PENDING',
      real_user_content: 'PENDING',
      user_visual_signoff: 'PENDING',
      current_user_cutover: 'NOT_STARTED',
      release: 'NOT_STARTED',
      release_publication: 'NOT_STARTED',
    },
  };
}

function closedSnapshot({ testedCommit = 'a'.repeat(40), closureCommit = 'b'.repeat(40) } = {}) {
  const files = new Map();
  const reliability = closedReliabilityFixture(files, testedCommit);
  reliability.closureProductCommit = closureCommit;
  const status = {
    phase: 'P2_06I_WINDOWS_VALIDATION_CLOSED_PROJECTED',
    product_source: 'P2_06I_WINDOWS_VALIDATION_CLOSED_PROJECTED',
    current_slice: 'P2_06I_WINDOWS_VALIDATION_CLOSED',
    next_slice: 'NEXT_SLICE_NOT_STARTED',
    migration: 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0033_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY',
    connector_contract: 'CONNECTOR_V14',
    current_product_head: closureCommit.slice(0, 7),
    p2_06_reliability: reliability,
  };
  const projected = `> 当前执行投影：\`${canonicalStandingFromManifest(status, { p206iClosed: true })}\``;
  return {
    manifest: { status },
    productHead: closureCommit,
    migrationIds: Array.from({ length: 33 }, (_, index) => index + 1),
    connectorVersion: 14,
    connectorRuntime: {
      sharedContract: 'AGENT_CONNECTOR_CONTRACT_VERSION',
      genericRoutes: "'/internal/v2/connector/events'",
      codexHook: '@sapilume/agent-connector-bridge/core-client client.event(',
      claudeCodeHook: '@sapilume/agent-connector-bridge/core-client client.event(',
    },
    restoreSchemaClassification: {
      sha256: 'd'.repeat(64),
      registry: {
        schema: 'P2_RESTORE_SCHEMA_CLASSIFICATION_V1',
        schemaVersion: 33,
        objects: [
          { objectName: 'seed', category: 'SEED_FROM_CURRENT_BUILD' },
          { objectName: 'bootstrap', category: 'TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE' },
          { objectName: 'restore', category: 'RESTORE' },
          { objectName: 'blocked', category: 'BLOCK_IF_NONEMPTY' },
          { objectName: 'rebuild', category: 'REBUILD' },
          { objectName: 'discard', category: 'DISCARD_AS_DEVICE_LOCAL' },
        ],
      },
      design: [
        '`SEED_FROM_CURRENT_BUILD` exact objects： `seed`',
        '`TARGET_EPHEMERAL_BOOTSTRAP` exact object `bootstrap`',
        '`RESTORE` exact objects： `restore`',
        '`BLOCK_IF_NONEMPTY` exact objects `blocked`',
        '`REBUILD` exact objects `rebuild`',
        '`DISCARD_AS_DEVICE_LOCAL` exact objects `discard`',
        '当前最终schema没有view',
      ].join('\n'),
    },
    currentDocuments: { current: projected },
    historicalDocuments: { oldDesign: SUPERSEDED_MARKER },
    closure: {
      expectedNodeVersion: '24.19.0',
      expectedPnpmVersion: '10.30.3',
      productExecutionRecord: `tested product commit ${testedCommit}`,
      productWorktreeClean: true,
      blueprintWorktreeClean: true,
      readEvidence(path, maximumBytes) {
        const bytes = files.get(path);
        if (bytes === undefined || bytes.length > maximumBytes) throw new Error('missing or oversized fixture evidence');
        return Buffer.from(bytes);
      },
      isFirstParentAncestor(ancestor, descendant, strict) {
        if (ancestor === testedCommit && descendant === closureCommit) return true;
        return !strict && ancestor === descendant;
      },
      productCommitsSinceTested() {
        return [{ commit: closureCommit, parentCount: 1, paths: ['docs/p2-execution-record.md'] }];
      },
    },
    fixtureEvidence: files,
  };
}

function rewriteScj1(snapshot, path, mutate) {
  const body = JSON.parse(snapshot.fixtureEvidence.get(path).toString('utf8'));
  mutate(body);
  return putScj1(snapshot.fixtureEvidence, path, body);
}

function remoteCell(snapshot, workflowId) {
  const remote = snapshot.manifest.status.p2_06_reliability.windows_remote_evidence;
  return workflowId === 'p2-windows-shared-preflight' ? remote.shared_preflight.x64 : remote.full_x64_suites[workflowId].x64;
}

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
    registry: { schema: 'P2_RESTORE_SCHEMA_CLASSIFICATION_V1', schemaVersion: 33, objects },
    design,
  };
  assert.deepEqual(validateRestoreSchemaClassification(binding), []);
  binding.registry.objects[2].category = 'REBUILD';
  assert.match(validateRestoreSchemaClassification(binding).join('\n'), /REBUILD missing se_sources/u);
  binding.sha256 = 'b'.repeat(64);
  assert.match(validateRestoreSchemaClassification(binding).join('\n'), /digest drifted/u);
});

test('accepts P3-01 through P3-06 without rewriting the unclosed P2 evidence history', () => {
  const status = reliabilityStatus({
    currentSlice: 'P3_01_IN_PROGRESS',
    nextSlice: 'P3_02_NOT_STARTED',
  });
  status.phase = 'P3_01_IN_PROGRESS_PROJECTED';
  status.product_source = 'P3_01_IN_PROGRESS_PROJECTED';
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0034_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  status.connector_contract = 'CONNECTOR_V15';
  status.p3_execution = {
    local_slice_status: {
      '00': 'IMPLEMENTED',
      '01': 'IN_PROGRESS',
      '02': 'NOT_STARTED',
      '03': 'NOT_STARTED',
      '04': 'NOT_STARTED',
      '05': 'NOT_STARTED',
      '06': 'NOT_STARTED',
    },
    restoreSchemaClassificationSha256: 'd'.repeat(64),
    localEvidencePaths: [],
    platformEvidencePaths: [],
  };
  status.p2_06_reliability = closedSnapshot().manifest.status.p2_06_reliability;
  status.p2_06_reliability.local_slice_status.I = 'IN_PROGRESS';
  status.p2_06_reliability.closureProductCommit = null;
  status.p2_06_reliability.restoreSchemaClassificationSha256 = 'c'.repeat(64);
  const snapshot = reliabilitySnapshot(status);
  snapshot.migrationIds = Array.from({ length: 34 }, (_, index) => index + 1);
  snapshot.connectorVersion = 15;
  snapshot.restoreSchemaClassification = {
    ...closedSnapshot().restoreSchemaClassification,
    sha256: 'd'.repeat(64),
    registry: { ...closedSnapshot().restoreSchemaClassification.registry, schemaVersion: 34 },
  };
  snapshot.currentDocuments.current = p3StandingDocument(status);

  assert.deepEqual(validateP2Standing(snapshot), []);

  status.p3_execution.local_slice_status['01'] = 'IMPLEMENTED';
  status.p3_execution.local_slice_status['02'] = 'IMPLEMENTED';
  status.current_slice = 'P3_02_IMPLEMENTED';
  status.next_slice = 'P3_03_NOT_STARTED';
  status.phase = 'P3_02_IMPLEMENTED_PROJECTED';
  status.product_source = 'P3_02_IMPLEMENTED_PROJECTED';
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.equal(canonicalStandingFromManifest(status), 'P3_02_IMPLEMENTED / P3_03_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0034 / CONNECTOR_V15');
  assert.deepEqual(validateP2Standing(snapshot), []);

  snapshot.manifest.status.connector_contract = 'CONNECTOR_V14';
  assert.match(validateP2Standing(snapshot).join('\n'), /connector contract does not match the P3 execution milestone/u);
  snapshot.manifest.status.connector_contract = 'CONNECTOR_V15';
  snapshot.restoreSchemaClassification.registry.schemaVersion = 33;
  assert.match(validateP2Standing(snapshot).join('\n'), /classification registry or design is malformed/u);

  snapshot.restoreSchemaClassification.registry.schemaVersion = 35;
  status.p3_execution.local_slice_status['03'] = 'IMPLEMENTED';
  status.current_slice = 'P3_03_IMPLEMENTED';
  status.next_slice = 'P3_04_NOT_STARTED';
  status.phase = 'P3_03_IMPLEMENTED_PROJECTED';
  status.product_source = 'P3_03_IMPLEMENTED_PROJECTED';
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0035_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  snapshot.migrationIds = Array.from({ length: 35 }, (_, index) => index + 1);
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.equal(canonicalStandingFromManifest(status), 'P3_03_IMPLEMENTED / P3_04_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0035 / CONNECTOR_V15');
  assert.deepEqual(validateP2Standing(snapshot), []);

  snapshot.restoreSchemaClassification.registry.schemaVersion = 34;
  assert.match(validateP2Standing(snapshot).join('\n'), /classification registry or design is malformed/u);

  snapshot.restoreSchemaClassification.registry.schemaVersion = 36;
  status.p3_execution.local_slice_status['04'] = 'IMPLEMENTED';
  status.current_slice = 'P3_04_IMPLEMENTED';
  status.next_slice = 'P3_05_NOT_STARTED';
  status.phase = 'P3_04_IMPLEMENTED_PROJECTED';
  status.product_source = 'P3_04_IMPLEMENTED_PROJECTED';
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0036_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  snapshot.migrationIds = Array.from({ length: 36 }, (_, index) => index + 1);
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.equal(canonicalStandingFromManifest(status), 'P3_04_IMPLEMENTED / P3_05_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15');
  assert.deepEqual(validateP2Standing(snapshot), []);

  status.p3_execution.local_slice_status['05'] = 'IN_PROGRESS';
  status.current_slice = 'P3_05_IN_PROGRESS';
  status.next_slice = 'P3_06_NOT_STARTED';
  status.phase = 'P3_05_IN_PROGRESS_PROJECTED';
  status.product_source = 'P3_05_IN_PROGRESS_PROJECTED';
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.equal(canonicalStandingFromManifest(status), 'P3_05_IN_PROGRESS / P3_06_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15');
  assert.deepEqual(validateP2Standing(snapshot), []);

  status.p3_execution.local_slice_status['05'] = 'IMPLEMENTED';
  status.current_slice = 'P3_05_IMPLEMENTED';
  status.phase = 'P3_05_IMPLEMENTED_PROJECTED';
  status.product_source = 'P3_05_IMPLEMENTED_PROJECTED';
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.equal(canonicalStandingFromManifest(status), 'P3_05_IMPLEMENTED / P3_06_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15');
  assert.deepEqual(validateP2Standing(snapshot), []);

  status.p3_execution.local_slice_status['06'] = 'IN_PROGRESS';
  status.current_slice = 'P3_06_IN_PROGRESS';
  status.next_slice = 'P3_07_NOT_STARTED';
  status.phase = 'P3_06_IN_PROGRESS_PROJECTED';
  status.product_source = 'P3_06_IN_PROGRESS_PROJECTED';
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.equal(canonicalStandingFromManifest(status), 'P3_06_IN_PROGRESS / P3_07_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15');
  assert.deepEqual(validateP2Standing(snapshot), []);

  status.p3_execution.local_slice_status['06'] = 'IMPLEMENTED';
  status.current_slice = 'P3_LOCAL_IMPLEMENTED';
  status.phase = 'P3_LOCAL_IMPLEMENTED_PROJECTED';
  status.product_source = 'P3_LOCAL_IMPLEMENTED_PROJECTED';
  snapshot.currentDocuments.current = p3StandingDocument(status);
  snapshot.manifest.next_step = 'P3_07_INDEPENDENT_PLATFORM_VALIDATION_NOT_STARTED_REQUIRES_SEPARATE_AUTHORIZATION';
  assert.equal(canonicalStandingFromManifest(status), 'P3_LOCAL_IMPLEMENTED / P3_07_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15');
  assert.deepEqual(validateP2Standing(snapshot), []);

  const expectedBlock = currentStandingBlock(status);
  const exactDocument = p3StandingDocument(status);
  for (const mutated of [
    { ...expectedBlock, schemaVersion: 'sapilume.current-standing.v5' },
    { ...expectedBlock, currentSlice: 'P3_06_IN_PROGRESS' },
    { ...expectedBlock, nextSlice: 'P3_06_NOT_STARTED' },
    { ...expectedBlock, migrationRange: '0001-0035' },
    { ...expectedBlock, connectorContract: 'CONNECTOR_V14' },
    { ...expectedBlock, localSliceStatus: { ...expectedBlock.localSliceStatus, '06': 'IN_PROGRESS' } },
  ]) {
    snapshot.currentDocuments.current = exactDocument.replace(JSON.stringify(expectedBlock), JSON.stringify(mutated));
    assert.match(validateP2Standing(snapshot).join('\n'), /exact structured current standing block/u);
  }
  snapshot.currentDocuments.current = exactDocument.replace('<!-- SAPILUME_CURRENT_STANDING_BEGIN -->', '+<!-- SAPILUME_CURRENT_STANDING_BEGIN -->');
  assert.match(validateP2Standing(snapshot).join('\n'), /exact structured current standing block/u);
  snapshot.currentDocuments.current = exactDocument;
  snapshot.manifest.next_step = 'P3_06_PERFORMANCE_COMPLETE_LOCAL_VERIFICATION_AND_DELIVERY_NOT_STARTED_CONTINUE_CURRENT_AUTHORIZED_SEQUENCE';
  assert.match(validateP2Standing(snapshot).join('\n'), /manifest next_step/u);
  snapshot.manifest.next_step = 'P3_07_INDEPENDENT_PLATFORM_VALIDATION_NOT_STARTED_REQUIRES_SEPARATE_AUTHORIZATION';

  snapshot.restoreSchemaClassification.registry.schemaVersion = 35;
  assert.match(validateP2Standing(snapshot).join('\n'), /classification registry or design is malformed/u);
});

test('projects P4 slices from the exact current matrix and rejects false completion', () => {
  const status = reliabilityStatus({ currentSlice: 'P4_01_IN_PROGRESS', nextSlice: 'P4_02_NOT_STARTED' });
  status.phase = 'P4_01_IN_PROGRESS_PROJECTED';
  status.product_source = 'P4_01_IN_PROGRESS_PROJECTED';
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0037_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  status.connector_contract = 'CONNECTOR_V15';
  status.p2_06_reliability = closedSnapshot().manifest.status.p2_06_reliability;
  status.p2_06_reliability.local_slice_status.I = 'IN_PROGRESS';
  status.p2_06_reliability.closureProductCommit = null;
  status.p3_execution = {
    local_slice_status: Object.fromEntries(['00', '01', '02', '03', '04', '05', '06'].map((slice) => [slice, 'IMPLEMENTED'])),
  };
  status.p4_execution = {
    local_slice_status: {
      '00': 'IMPLEMENTED',
      '01': 'IN_PROGRESS',
      '02': 'NOT_STARTED',
      '03': 'NOT_STARTED',
      '04': 'NOT_STARTED',
      '05': 'NOT_STARTED',
      '06': 'NOT_STARTED',
      '07': 'NOT_STARTED',
      '08': 'NOT_STARTED',
      '09': 'NOT_STARTED',
    },
    restoreSchemaClassificationSha256: 'd'.repeat(64),
    productExecutionRecord: 'docs/p4-execution-record.md',
  };
  const snapshot = reliabilitySnapshot(status);
  snapshot.migrationIds = Array.from({ length: 37 }, (_, index) => index + 1);
  snapshot.connectorVersion = 15;
  snapshot.restoreSchemaClassification = {
    ...closedSnapshot().restoreSchemaClassification,
    sha256: 'd'.repeat(64),
    registry: { ...closedSnapshot().restoreSchemaClassification.registry, schemaVersion: 37 },
  };
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.equal(currentStandingBlock(status).schemaVersion, 'sapilume.current-standing.v7');
  assert.deepEqual(validateP2Standing(snapshot), []);

  status.p4_execution.local_slice_status['01'] = 'IMPLEMENTED';
  status.current_slice = 'P4_01_IMPLEMENTED';
  status.phase = 'P4_01_IMPLEMENTED_PROJECTED';
  status.product_source = 'P4_01_IMPLEMENTED_PROJECTED';
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.deepEqual(validateP2Standing(snapshot), []);
  status.p4_execution.local_slice_status['03'] = 'IMPLEMENTED';
  assert.match(validateP2Standing(snapshot).join('\n'), /P4 execution matrix is invalid/u);
  status.p4_execution.local_slice_status['03'] = 'NOT_STARTED';
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0038_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  assert.match(validateP2Standing(snapshot).join('\n'), /active migrations do not match the P4/u);
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0037_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  status.p4_execution.restoreSchemaClassificationSha256 = 'e'.repeat(64);
  assert.match(validateP2Standing(snapshot).join('\n'), /classification digest drifted/u);

  status.p4_execution.restoreSchemaClassificationSha256 = 'd'.repeat(64);
  for (const slice of ['02', '03', '04', '05', '06']) status.p4_execution.local_slice_status[slice] = 'IMPLEMENTED';
  status.current_slice = 'P4_06_IMPLEMENTED';
  status.next_slice = 'P4_07_NOT_STARTED';
  status.phase = 'P4_06_IMPLEMENTED_PROJECTED';
  status.product_source = 'P4_06_IMPLEMENTED_PROJECTED';
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0042_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  snapshot.migrationIds = Array.from({ length: 42 }, (_, index) => index + 1);
  snapshot.restoreSchemaClassification.registry.schemaVersion = 42;
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.deepEqual(validateP2Standing(snapshot), []);
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0041_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  assert.match(validateP2Standing(snapshot).join('\n'), /active migrations do not match the P4/u);

  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0042_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  for (const slice of ['07', '08']) status.p4_execution.local_slice_status[slice] = 'IMPLEMENTED';
  status.p4_execution.local_slice_status['09'] = 'IN_PROGRESS';
  status.current_slice = 'P4_09_IN_PROGRESS';
  status.next_slice = 'NEXT_SLICE_NOT_STARTED';
  status.phase = 'P4_09_IN_PROGRESS_PROJECTED';
  status.product_source = 'P4_09_IN_PROGRESS_PROJECTED';
  snapshot.currentDocuments.current = p3StandingDocument(status);
  assert.deepEqual(validateP2Standing(snapshot), []);

  status.p4_execution.local_slice_status['08'] = 'NOT_STARTED';
  assert.match(validateP2Standing(snapshot).join('\n'), /P4 execution matrix is invalid/u);
});

function p5Snapshot() {
  const p4Candidate = 'a'.repeat(40);
  const p4Tree = '1'.repeat(40);
  const parent = 'c'.repeat(40);
  const parentTree = '2'.repeat(40);
  const result = 'e'.repeat(40);
  const resultTree = '3'.repeat(40);
  const blueprintInput = 'b'.repeat(40);
  const recordDigest = 'f'.repeat(64);
  const status = reliabilityStatus({ currentSlice: 'P5_01_IMPLEMENTED', nextSlice: 'P5_02_NOT_STARTED' });
  status.phase = 'P5_01_IMPLEMENTED_PROJECTED';
  status.product_source = 'P5_01_IMPLEMENTED_PROJECTED';
  status.current_product_head = result;
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0043_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  status.connector_contract = 'CONNECTOR_V15';
  status.p2_06_reliability = closedSnapshot().manifest.status.p2_06_reliability;
  status.p2_06_reliability.local_slice_status.I = 'IN_PROGRESS';
  status.p2_06_reliability.closureProductCommit = null;
  status.p3_execution = {
    local_slice_status: Object.fromEntries(['00', '01', '02', '03', '04', '05', '06'].map((slice) => [slice, IMPLEMENTED])),
  };
  status.p4_execution = {
    local_slice_status: Object.fromEntries(['00', '01', '02', '03', '04', '05', '06', '07', '08'].map((slice) => [slice, IMPLEMENTED])),
    restoreSchemaClassificationSha256: 'd'.repeat(64),
    productExecutionRecord: 'docs/p4-execution-record.md',
    platform_validation: { testedProductCommit: p4Candidate, testedProductTree: p4Tree },
  };
  status.p4_execution.local_slice_status['09'] = IN_PROGRESS;
  const pendingMigration = { status: 'PENDING', version: null, slice: null, covered_by: null };
  const dormantTrack = {
    status: NOT_STARTED,
    tested_product_commit: null,
    tested_product_tree: null,
    blueprint_input_commit: null,
    evidence_refs: [],
  };
  status.p5_execution = {
    schemaVersion: 'sapilume.p5-execution.v1',
    entry_gate: {
      disposition: 'SUPERSEDED_BY_USER',
      p4_candidate_product_commit: p4Candidate,
      p4_candidate_product_tree: p4Tree,
    },
    baseline: {
      product_parent_commit: parent,
      product_parent_tree: parentTree,
      blueprint_input_commit: blueprintInput,
      provider_snapshot_sha256: '9'.repeat(64),
    },
    local_slice_status: {
      '00': IMPLEMENTED,
      '01': IMPLEMENTED,
      '02': NOT_STARTED,
      '03': NOT_STARTED,
      '04': NOT_STARTED,
      '05': NOT_STARTED,
      '06': NOT_STARTED,
      '07': NOT_STARTED,
      '08': NOT_STARTED,
      '09': NOT_STARTED,
    },
    local_slice_receipts: {
      '01': {
        parent_product_commit: parent,
        resulting_product_commit: result,
        tested_product_tree: resultTree,
        blueprint_input_commit: blueprintInput,
        product_execution_record_sha256: recordDigest,
      },
    },
    migration_version_by_logical_id: {
      'P5-M1': { status: 'APPLIED', version: 43, slice: '01', covered_by: null },
      'P5-M2': { ...pendingMigration },
      'P5-M3': { ...pendingMigration },
      'P5-M4': { ...pendingMigration },
      'P5-M5': { ...pendingMigration },
      'P5-M6': { ...pendingMigration },
      'P5-M7': { ...pendingMigration },
      'P5-M8': { ...pendingMigration },
      'P5-M9': { ...pendingMigration },
      'P5-M10': { ...pendingMigration },
    },
    migration_after_slice: { '00': 42, '01': 43, '02': null, '03': null, '04': null, '05': null, '06': null, '07': null, '08': null },
    connector_contract: 'CONNECTOR_V15',
    restoreSchemaClassificationSha256: 'd'.repeat(64),
    productExecutionRecord: 'docs/p5-execution-record.md',
    p5_09_tracks: Object.fromEntries(P5_TRACKS.map((track) => [track, structuredClone(dormantTrack)])),
  };
  const snapshot = reliabilitySnapshot(status);
  snapshot.productHead = result;
  snapshot.migrationIds = Array.from({ length: 43 }, (_, index) => index + 1);
  snapshot.connectorVersion = 15;
  snapshot.restoreSchemaClassification = {
    ...closedSnapshot().restoreSchemaClassification,
    sha256: 'd'.repeat(64),
    registry: { ...closedSnapshot().restoreSchemaClassification.registry, schemaVersion: 43 },
  };
  snapshot.productTree = (commit) =>
    new Map([
      [p4Candidate, p4Tree],
      [parent, parentTree],
      [result, resultTree],
    ]).get(commit) ?? null;
  snapshot.productFirstParent = (commit) => (commit === result ? parent : null);
  snapshot.productFileSha256 = (commit, path) => (commit === result && path === 'docs/p5-execution-record.md' ? recordDigest : null);
  snapshot.isBlueprintAncestor = (commit) => commit === blueprintInput;
  snapshot.p5EvidenceExists = () => true;
  snapshot.currentDocuments.current = p3StandingDocument(status);
  return snapshot;
}

const IMPLEMENTED = 'IMPLEMENTED';
const NOT_STARTED = 'NOT_STARTED';
const IN_PROGRESS = 'IN_PROGRESS';
const P5_TRACKS = ['platform', 'synthetic_remote', 'real_remote', 'real_user'];

test('projects P5 from one canonical owner and rejects fallback, skipped slices, premature migrations and mixed evidence', () => {
  const snapshot = p5Snapshot();
  const status = snapshot.manifest.status;
  assert.deepEqual(p5Summary(status.p5_execution), {
    currentSlice: 'P5_01_IMPLEMENTED',
    nextSlice: 'P5_02_NOT_STARTED',
    restoreSchemaVersion: 43,
  });
  assert.equal(currentStandingBlock(status).schemaVersion, 'sapilume.current-standing.v8');
  assert.deepEqual(validateP2Standing(snapshot), []);

  const p508InProgress = structuredClone(status.p5_execution);
  for (const slice of ['02', '03', '04', '05', '06', '07']) {
    p508InProgress.local_slice_status[slice] = IMPLEMENTED;
    p508InProgress.migration_after_slice[slice] = 43;
  }
  p508InProgress.local_slice_status['08'] = IN_PROGRESS;
  p508InProgress.migration_after_slice['08'] = null;
  assert.deepEqual(p5Summary(p508InProgress), {
    currentSlice: 'P5_08_IN_PROGRESS',
    nextSlice: 'P5_09_NOT_STARTED',
    restoreSchemaVersion: 43,
  });

  const execution = status.p5_execution;
  const saved = structuredClone(execution);
  delete execution.baseline.provider_snapshot_sha256;
  assert.equal(canonicalStandingFromManifest(status).startsWith('P4_09_IN_PROGRESS'), false);
  assert.match(validateP2Standing(snapshot).join('\n'), /P5 baseline is malformed/u);
  status.p5_execution = structuredClone(saved);

  status.p5_execution.local_slice_status['03'] = IMPLEMENTED;
  assert.match(validateP2Standing(snapshot).join('\n'), /P5 execution matrix is invalid/u);
  status.p5_execution = structuredClone(saved);
  status.p5_execution.local_slice_status['01'] = IN_PROGRESS;
  status.p5_execution.local_slice_status['02'] = IN_PROGRESS;
  assert.match(validateP2Standing(snapshot).join('\n'), /P5 execution matrix is invalid/u);
  status.p5_execution = structuredClone(saved);

  status.p5_execution.migration_version_by_logical_id['P5-M2'] = { status: 'APPLIED', version: 44, slice: '02', covered_by: null };
  assert.match(validateP2Standing(snapshot).join('\n'), /unfinished slice 02/u);
  status.p5_execution = structuredClone(saved);
  status.p5_execution.migration_version_by_logical_id['P5-M2'] = { status: 'OMITTED', version: null, slice: '01', covered_by: 'P5-M1' };
  assert.match(validateP2Standing(snapshot).join('\n'), /mandatory and cannot be omitted/u);
  status.p5_execution = structuredClone(saved);

  status.p5_execution.local_slice_receipts['01'].parent_product_commit = '4'.repeat(40);
  assert.match(validateP2Standing(snapshot).join('\n'), /parent does not continue/u);
  status.p5_execution = structuredClone(saved);
  status.p5_execution.local_slice_receipts['01'].tested_product_tree = '5'.repeat(40);
  assert.match(validateP2Standing(snapshot).join('\n'), /tested tree does not match/u);
  status.p5_execution = structuredClone(saved);
  status.p5_execution.local_slice_receipts['01'].blueprint_input_commit = '6'.repeat(40);
  assert.match(validateP2Standing(snapshot).join('\n'), /blueprint input/u);
  status.p5_execution = structuredClone(saved);

  const evidenceRef = '04-P5执行证据/P5-09/shared.json';
  for (const track of P5_TRACKS) {
    status.p5_execution.p5_09_tracks[track] = {
      status: 'PASSED',
      tested_product_commit: saved.local_slice_receipts['01'].resulting_product_commit,
      tested_product_tree: saved.local_slice_receipts['01'].tested_product_tree,
      blueprint_input_commit: saved.baseline.blueprint_input_commit,
      evidence_refs: [`04-P5执行证据/P5-09/${track}.json`],
    };
  }
  status.p5_execution.local_slice_status['02'] = IMPLEMENTED;
  for (const slice of ['03', '04', '05', '06', '07', '08']) status.p5_execution.local_slice_status[slice] = IMPLEMENTED;
  status.p5_execution.local_slice_status['09'] = IMPLEMENTED;
  status.p5_execution.p5_09_tracks.real_user.tested_product_commit = '7'.repeat(40);
  assert.match(validateP2Standing(snapshot).join('\n'), /passed tracks do not share one exact candidate identity/u);
  status.p5_execution.p5_09_tracks.real_user.tested_product_commit = saved.local_slice_receipts['01'].resulting_product_commit;
  status.p5_execution.p5_09_tracks.real_user.evidence_refs = [evidenceRef];
  status.p5_execution.p5_09_tracks.platform.evidence_refs = [evidenceRef];
  assert.match(validateP2Standing(snapshot).join('\n'), /reuses platform evidence/u);

  delete status.p5_execution;
  assert.equal(canonicalStandingFromManifest(status).startsWith('P4_09_IN_PROGRESS'), true);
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
    release_boundary: {
      production_trust_signing: 'PENDING',
      real_user_content: 'PENDING',
      user_visual_signoff: 'PENDING',
      current_user_cutover: 'NOT_STARTED',
      release: 'NOT_STARTED',
      release_publication: 'NOT_STARTED',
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
  assert.match(validateWindowsValidationTopology(reliability).join('\n'), /support boundary drifted/u);
});

test('rejects the retired contract specifier without rejecting the canonical v14 contract name', () => {
  const snapshot = validSnapshot({ slice: 'P2_05B_IMPLEMENTED', migrationMax: 28, connector: 14 });
  snapshot.connectorRuntime.codexHook = '@sapilume/contracts/connector-contract client.event(';
  assert.match(validateP2Standing(snapshot).join('\n'), /vNext runtime is incomplete/u);
});

test('rejects any closure reference document that restores the retired V2 projection', () => {
  const snapshot = validSnapshot();
  snapshot.closureReferenceDocuments = {
    design: 'P2_06I_CLOSURE_PREDICATE_V3',
    retiredProjection: 'P2_06I_CLOSURE_PREDICATE_V2',
  };
  assert.match(validateP2Standing(snapshot).join('\n'), /retiredProjection does not reference only P2_06I_CLOSURE_PREDICATE_V3/u);
});

test('projects P2-06I CLOSED only from one fully valid bounded V3 evidence set', () => {
  const snapshot = closedSnapshot();
  assert.deepEqual(validateP206IClosurePredicateV3(snapshot), []);
  assert.deepEqual(validateP2Standing(snapshot), []);
  assert.equal(
    canonicalStandingFromManifest(snapshot.manifest.status, { p206iClosed: true }),
    'P2_06I_WINDOWS_VALIDATION_CLOSED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0033 / CONNECTOR_V14',
  );
});

test('rejects a PASSED remote cell with an empty commit projection', () => {
  const snapshot = closedSnapshot();
  remoteCell(snapshot, 'p2-codex-windows').fullCommit = null;
  assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /fullCommit projection drifted/u);
});

test('rejects a validly encoded remote receipt for the wrong product commit', () => {
  const snapshot = closedSnapshot();
  const cell = remoteCell(snapshot, 'p2-hermes-windows');
  const stored = rewriteScj1(snapshot, cell.receiptPath, (receipt) => {
    receipt.fullCommit = 'c'.repeat(40);
  });
  cell.fullCommit = 'c'.repeat(40);
  cell.receiptDigest = stored.digest;
  assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /does not bind testedProductCommit/u);
});

test('rejects otherwise valid remote receipts mixed across orchestrator runs', () => {
  const snapshot = closedSnapshot();
  const cell = remoteCell(snapshot, 'p2-openclaw-windows');
  const stored = rewriteScj1(snapshot, cell.receiptPath, (receipt) => {
    receipt.runId = '654321';
    receipt.runUrl = `https://github.com/example/sapilume/actions/runs/${receipt.runId}/job/${receipt.jobId}`;
  });
  cell.runId = '654321';
  cell.runUrl = `https://github.com/example/sapilume/actions/runs/${cell.runId}/job/${cell.jobId}`;
  cell.receiptDigest = stored.digest;
  assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /mixed across orchestrator runs/u);
});

test('rejects a receipt whose artifact ref digest does not match reopened bytes', () => {
  const snapshot = closedSnapshot();
  const cell = remoteCell(snapshot, 'p2-cline-windows');
  const stored = rewriteScj1(snapshot, cell.receiptPath, (receipt) => {
    receipt.artifactRef.sha256 = 'e'.repeat(64);
  });
  cell.artifactHash = 'e'.repeat(64);
  cell.receiptDigest = stored.digest;
  assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /artifactRef length or digest does not match exact bytes/u);
});

test('rejects physical evidence missing any of the six PASSED coverage branches', () => {
  const snapshot = closedSnapshot();
  const cell = snapshot.manifest.status.p2_06_reliability.windows_physical_evidence.windows_11_x64;
  const stored = rewriteScj1(snapshot, cell.evidencePath, (evidence) => {
    evidence.coverage.ui = { status: 'NOT_RUN', evidenceRefs: [] };
  });
  cell.coverage.ui = 'NOT_RUN';
  cell.evidenceDigest = stored.digest;
  assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /does not have six PASSED coverage branches/u);
});

test('rejects a findings index with a correctly projected open finding', () => {
  const snapshot = closedSnapshot();
  const reliability = snapshot.manifest.status.p2_06_reliability;
  const receiptCell = remoteCell(snapshot, 'p2-codex-windows');
  const receiptBytes = snapshot.fixtureEvidence.get(receiptCell.receiptPath);
  const receipt = JSON.parse(receiptBytes.toString('utf8'));
  const finding = {
    findingId: 'WIN-P2-06I-001',
    observedCommit: reliability.testedProductCommit,
    environment: {
      kind: 'REMOTE_CI',
      workflowId: receipt.workflowId,
      matrixArch: receipt.matrixArch,
      runId: receipt.runId,
      jobId: receipt.jobId,
      runnerImage: receipt.runnerImage,
      runnerOs: receipt.runnerOs,
    },
    steps: ['run the bounded remote cell'],
    expected: 'the cell passes',
    actual: 'an unresolved observation remains',
    evidenceRefs: [{ path: receiptCell.receiptPath, bytes: receiptBytes.length, sha256: digest(receiptBytes) }],
    suspectedOwner: 'scripts/p2-standing-consistency-lib.mjs',
    severity: 'MAJOR',
    status: 'NEW',
    retestCommit: null,
  };
  const path = reliability.windows_findings.indexPath;
  const stored = putScj1(snapshot.fixtureEvidence, path, {
    schema: 'WINDOWS_FINDINGS_INDEX_V1',
    testedProductCommit: reliability.testedProductCommit,
    entries: [finding],
  });
  reliability.windows_findings.indexDigest = stored.digest;
  reliability.windows_findings.statusCounts.NEW = 1;
  assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /still contain an open status/u);
});

for (const kind of ['REMOTE_CI', 'PHYSICAL']) {
  test(`matches ${kind} finding provenance exactly while accepting a distinct valid retest`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-standing-provenance-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const hooks = join(root, 'hooks');
    mkdirSync(hooks);
    const config = join(root, 'empty-git-config');
    writeFileSync(config, '');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = config;
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Standing Fixture',
          '-c',
          'user.email=standing@example.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          `core.hooksPath=${hooks}`,
          ...args,
        ],
        { cwd: root, env, encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024 },
      ).trim();
    git('init', '-q');
    const commit = (content) => {
      writeFileSync(join(root, 'README.md'), content);
      git('add', 'README.md');
      git('commit', '-q', '-m', content);
      return git('rev-parse', 'HEAD');
    };
    const observedCommit = commit('observed');
    const testedCommit = commit('repaired');
    const closureCommit = commit('closure documentation');
    const snapshot = closedSnapshot({ testedCommit, closureCommit });
    snapshot.closure.isFirstParentAncestor = (ancestor, descendant, strict) => isFirstParentAncestor(root, ancestor, descendant, strict);
    snapshot.closure.productCommitsSinceTested = () => [{ commit: closureCommit, parentCount: 1, paths: ['README.md'] }];
    const reliability = snapshot.manifest.status.p2_06_reliability;
    const sourcePath =
      kind === 'REMOTE_CI' ? remoteCell(snapshot, 'p2-codex-windows').receiptPath : reliability.windows_physical_evidence.windows_11_x64.evidencePath;
    const retest = JSON.parse(snapshot.fixtureEvidence.get(sourcePath).toString('utf8'));
    const observed = structuredClone(retest);
    observed.fullCommit = observedCommit;
    observed.result = 'FAILED';
    let environment;
    if (kind === 'REMOTE_CI') {
      observed.runId = '111111';
      observed.jobId = '1111';
      observed.runUrl = 'https://github.com/example/sapilume/actions/runs/111111/job/1111';
      environment = Object.fromEntries(['workflowId', 'matrixArch', 'runId', 'jobId', 'runnerImage', 'runnerOs'].map((key) => [key, observed[key]]));
    } else {
      observed.roots = {
        installationRoot: 'D:\\SapilumeValidation\\old-run\\install',
        tempRoot: 'D:\\SapilumeValidation\\old-run\\temp',
        agentFixtureRoots: ['D:\\SapilumeValidation\\old-run\\agents'],
      };
      observed.coverage.ui.status = 'FAILED';
      environment = Object.fromEntries(['cellId', 'machineId', 'osVersion', 'osBuild', 'arch', 'roots'].map((key) => [key, observed[key]]));
    }
    environment.kind = kind;
    const observedPath = `04-P2执行证据/P2-06I/test/${kind}-observed.scj1.json`;
    const retestPath = `04-P2执行证据/P2-06I/test/${kind}-retest.scj1.json`;
    const writeFinding = ({
      current = retest,
      original = observed,
      originalEnvironment = environment,
      omitObserved = false,
      status = 'VERIFIED_FIXED',
    } = {}) => {
      const refs = [];
      for (const [path, body] of [
        [observedPath, original],
        [retestPath, current],
      ]) {
        const stored = putScj1(snapshot.fixtureEvidence, path, body);
        if (path !== observedPath || !omitObserved) refs.push({ path, bytes: stored.bytes.length, sha256: stored.digest });
      }
      refs.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
      const stored = putScj1(snapshot.fixtureEvidence, reliability.windows_findings.indexPath, {
        schema: 'WINDOWS_FINDINGS_INDEX_V1',
        testedProductCommit: testedCommit,
        entries: [
          {
            findingId: 'WIN-P2-06I-001',
            observedCommit,
            environment: originalEnvironment,
            steps: ['exercise the original owning cell'],
            expected: 'the operation passes',
            actual: 'original failure and a separate retest',
            evidenceRefs: refs,
            suspectedOwner: 'Windows fixture owner',
            severity: 'MAJOR',
            status,
            retestCommit: testedCommit,
          },
        ],
      });
      reliability.windows_findings.indexDigest = stored.digest;
      for (const key of Object.keys(reliability.windows_findings.statusCounts)) reliability.windows_findings.statusCounts[key] = key === status ? 1 : 0;
    };
    writeFinding();
    assert.deepEqual(validateP206IClosurePredicateV3(snapshot), []);
    writeFinding({ omitObserved: true });
    assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /no matching observed-commit source/u);
    const changedEnvironment = structuredClone(environment);
    if (kind === 'REMOTE_CI') changedEnvironment.runId = '999999';
    else changedEnvironment.roots.tempRoot = 'D:\\SapilumeValidation\\different\\temp';
    writeFinding({ originalEnvironment: changedEnvironment });
    assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /no matching observed-commit source/u);
    const wrongEnvironment = structuredClone(retest);
    if (kind === 'REMOTE_CI') wrongEnvironment.runnerImage = 'windows-2022';
    else wrongEnvironment.machineId = 'different-machine';
    writeFinding({ current: wrongEnvironment });
    assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /no matching PASSED retest source/u);
    writeFinding({ current: { ...retest, fullCommit: observedCommit } });
    assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /no matching PASSED retest source/u);
    writeFinding({ current: { ...retest, result: 'FAILED' }, status: 'RETEST_FAILED' });
    const failed = validateP206IClosurePredicateV3(snapshot).join('\n');
    assert.match(failed, /still contain an open status/u);
    assert.doesNotMatch(failed, /no matching FAILED retest source/u);
    if (kind === 'PHYSICAL') {
      const dirty = structuredClone(retest);
      dirty.coverage.cleanup.status = 'FAILED';
      dirty.coverage.cleanup.residuals = [{ kind: 'SCAN_FAILURE', phase: 'ENUMERATE_PATHS', errorCode: 'EACCES' }];
      writeFinding({ current: dirty });
      assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /PASSED result requires all six coverage branches/u);
    }
  });
}

test('rejects a closure commit range that changes production code', () => {
  const snapshot = closedSnapshot();
  snapshot.closure.productCommitsSinceTested = () => [{ commit: snapshot.productHead, parentCount: 1, paths: ['apps/core/src/main.ts'] }];
  assert.match(validateP206IClosurePredicateV3(snapshot).join('\n'), /changes a non-document path/u);
});

test('rejects closure while either repository worktree is dirty', () => {
  const snapshot = closedSnapshot();
  snapshot.closure.productWorktreeClean = false;
  snapshot.closure.blueprintWorktreeClean = false;
  const errors = validateP206IClosurePredicateV3(snapshot).join('\n');
  assert.match(errors, /product worktree is dirty/u);
  assert.match(errors, /blueprint worktree is dirty/u);
});

test('rejects release publication overreach while P2-06I is still in progress', () => {
  const status = reliabilityStatus({
    currentSlice: 'P2_06I_WINDOWS_VALIDATION_IN_PROGRESS',
    nextSlice: 'NEXT_SLICE_NOT_STARTED',
  });
  status.migration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0033_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';
  status.p2_06_reliability.local_slice_status = {
    A: 'CLOSED',
    B: 'LOCAL_VERIFIED',
    C: 'LOCAL_VERIFIED',
    D: 'LOCAL_VERIFIED',
    E: 'LOCAL_VERIFIED',
    F: 'LOCAL_VERIFIED',
    G: 'LOCAL_VERIFIED',
    H: 'LOCAL_VERIFIED',
    I: 'IN_PROGRESS',
  };
  const closed = closedSnapshot();
  status.p2_06_reliability.windows_remote_evidence = closed.manifest.status.p2_06_reliability.windows_remote_evidence;
  for (const { cell } of remoteManifestTestCells(status.p2_06_reliability.windows_remote_evidence)) {
    Object.assign(cell, {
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
  }
  status.p2_06_reliability.windows_support_policy = closed.manifest.status.p2_06_reliability.windows_support_policy;
  status.p2_06_reliability.release_boundary = closed.manifest.status.p2_06_reliability.release_boundary;
  status.p2_06_reliability.release_boundary.release_publication = 'COMPLETED';
  const snapshot = reliabilitySnapshot(status);
  snapshot.migrationIds = Array.from({ length: 33 }, (_, index) => index + 1);
  snapshot.currentDocuments.current = `> 当前执行投影：\`${canonicalStandingFromManifest(status)}\``;
  assert.match(validateP2Standing(snapshot).join('\n'), /release boundary overreaches validation scope/u);
});

function remoteManifestTestCells(remote) {
  return [remote.shared_preflight.x64, ...Object.values(remote.full_x64_suites).map((suite) => suite.x64)].map((cell) => ({ cell }));
}
