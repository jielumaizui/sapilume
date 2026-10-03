import { execFileSync } from 'node:child_process';
import { validateP206IClosurePredicateV3, validateP206IReleaseBoundary } from './p2-standing-closure-predicate-v3.mjs';
import { productDocumentationDescendant, p5Summary, validateP5Execution } from './p5-standing-consistency-lib.mjs';
import { p6Summary, validateP6Execution } from './p6-standing-consistency-lib.mjs';

export { p5Summary } from './p5-standing-consistency-lib.mjs';

export function isFirstParentAncestor(root, ancestor, descendant, strict) {
  if (strict && ancestor === descendant) return false;
  return execFileSync('git', ['rev-list', '--first-parent', descendant], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  })
    .trim()
    .split(/\r?\n/u)
    .includes(ancestor);
}

export const SUPERSEDED_MARKER = 'CURRENT_STANDING_SUPERSEDES_THIS_POINT_IN_TIME_SECTION';

const POINT_IN_TIME = /<!-- SAPILUME_POINT_IN_TIME_BEGIN -->[\s\S]*?<!-- SAPILUME_POINT_IN_TIME_END -->/gu;
const MIGRATION = /^SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_(\d{4})_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY$/u;
const CONNECTOR = /^CONNECTOR_V(\d+)$/u;
const CURRENT_STANDING_PROJECTION = /当前(?:产品)?(?:\s+standing|执行投影)[：:]\s*`([^`\r\n]+)`/u;
const CURRENT_STANDING_BLOCK = /^<!-- SAPILUME_CURRENT_STANDING_BEGIN -->\r?\n([^\r\n]+)\r?\n<!-- SAPILUME_CURRENT_STANDING_END -->$/gmu;
const P3_LOCAL_NEXT_STEP = 'P3_07_INDEPENDENT_PLATFORM_VALIDATION_NOT_STARTED_REQUIRES_SEPARATE_AUTHORIZATION';

const LOCAL_VERIFIED = 'LOCAL_VERIFIED';
const NOT_STARTED = 'NOT_STARTED';
const IN_PROGRESS = 'IN_PROGRESS';
const RELIABILITY_SLICE_ORDER = ['C', 'E', 'D', 'F', 'G', 'H', 'I'];
const WINDOWS_X64_SUITES = ['claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode'].map((suite) => `p2-${suite}-windows`);
const WINDOWS_REMOTE_CELL_FIELDS = ['artifactHash', 'fullCommit', 'jobId', 'receiptDigest', 'receiptPath', 'runId', 'runUrl', 'runnerImage', 'status'];
const RESTORE_SCHEMA_CATEGORY_SECTIONS = [
  ['SEED_FROM_CURRENT_BUILD', '`SEED_FROM_CURRENT_BUILD` exact objects：', '`TARGET_EPHEMERAL_BOOTSTRAP` exact object'],
  ['TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE', '`TARGET_EPHEMERAL_BOOTSTRAP` exact object', '`RESTORE` exact objects：'],
  ['RESTORE', '`RESTORE` exact objects：', '`BLOCK_IF_NONEMPTY` exact objects'],
  ['BLOCK_IF_NONEMPTY', '`BLOCK_IF_NONEMPTY` exact objects', '`REBUILD` exact objects'],
  ['REBUILD', '`REBUILD` exact objects', '`DISCARD_AS_DEVICE_LOCAL` exact objects'],
  ['DISCARD_AS_DEVICE_LOCAL', '`DISCARD_AS_DEVICE_LOCAL` exact objects', '当前最终schema没有view'],
];
const RELIABILITY_MILESTONES = [
  {
    slice: 'C',
    localStatus: IN_PROGRESS,
    currentSlice: 'P2_06C_PORTABLE_ARCHIVE_EXPORT_IN_PROGRESS',
    nextSlice: 'P2_06E_INSTALLATION_LIFECYCLE_NOT_STARTED',
    migrationMaximums: [28, 29],
  },
  {
    slice: 'C',
    localStatus: LOCAL_VERIFIED,
    currentSlice: 'P2_06C_PORTABLE_ARCHIVE_EXPORT_LOCAL_VERIFIED',
    nextSlice: 'P2_06E_INSTALLATION_LIFECYCLE_NOT_STARTED',
    migrationMaximums: [29],
  },
  {
    slice: 'E',
    localStatus: IN_PROGRESS,
    currentSlice: 'P2_06E_INSTALLATION_LIFECYCLE_IN_PROGRESS',
    nextSlice: 'P2_06D_PORTABLE_RESTORE_NOT_STARTED',
    migrationMaximums: [29, 30],
  },
  {
    slice: 'E',
    localStatus: LOCAL_VERIFIED,
    currentSlice: 'P2_06E_INSTALLATION_LIFECYCLE_LOCAL_VERIFIED',
    nextSlice: 'P2_06D_PORTABLE_RESTORE_NOT_STARTED',
    migrationMaximums: [30],
  },
  {
    slice: 'D',
    localStatus: IN_PROGRESS,
    currentSlice: 'P2_06D_PORTABLE_RESTORE_IN_PROGRESS',
    nextSlice: 'P2_06F_TRUSTED_PACKAGE_UPGRADE_NOT_STARTED',
    migrationMaximums: [30, 31],
  },
  {
    slice: 'D',
    localStatus: LOCAL_VERIFIED,
    currentSlice: 'P2_06D_PORTABLE_RESTORE_LOCAL_VERIFIED',
    nextSlice: 'P2_06F_TRUSTED_PACKAGE_UPGRADE_NOT_STARTED',
    migrationMaximums: [31],
  },
  {
    slice: 'F',
    localStatus: IN_PROGRESS,
    currentSlice: 'P2_06F_TRUSTED_PACKAGE_UPGRADE_IN_PROGRESS',
    nextSlice: 'P2_06G_DIAGNOSTICS_NOT_STARTED',
    migrationMaximums: [31],
  },
  {
    slice: 'F',
    localStatus: LOCAL_VERIFIED,
    currentSlice: 'P2_06F_TRUSTED_PACKAGE_UPGRADE_LOCAL_VERIFIED',
    nextSlice: 'P2_06G_DIAGNOSTICS_NOT_STARTED',
    migrationMaximums: [31],
  },
  {
    slice: 'G',
    localStatus: IN_PROGRESS,
    currentSlice: 'P2_06G_DIAGNOSTICS_IN_PROGRESS',
    nextSlice: 'P2_06H_LOCAL_FULL_AUDIT_NOT_STARTED',
    migrationMaximums: [31],
  },
  {
    slice: 'G',
    localStatus: LOCAL_VERIFIED,
    currentSlice: 'P2_06G_DIAGNOSTICS_LOCAL_VERIFIED',
    nextSlice: 'P2_06H_LOCAL_FULL_AUDIT_NOT_STARTED',
    migrationMaximums: [31],
  },
  {
    slice: 'H',
    localStatus: IN_PROGRESS,
    currentSlice: 'P2_06H_LOCAL_FULL_AUDIT_IN_PROGRESS',
    nextSlice: 'P2_06I_WINDOWS_VALIDATION_NOT_STARTED',
    migrationMaximums: [31],
  },
  {
    slice: 'H',
    localStatus: LOCAL_VERIFIED,
    currentSlice: 'P2_06H_LOCAL_FULL_AUDIT_LOCAL_VERIFIED',
    nextSlice: 'P2_06I_WINDOWS_VALIDATION_NOT_STARTED',
    migrationMaximums: [31],
  },
  {
    slice: 'I',
    localStatus: IN_PROGRESS,
    currentSlice: 'P2_06I_WINDOWS_VALIDATION_IN_PROGRESS',
    nextSlice: 'NEXT_SLICE_NOT_STARTED',
    migrationMaximums: [31, 32, 33],
  },
  {
    slice: 'I',
    localStatus: LOCAL_VERIFIED,
    currentSlice: 'P2_06I_WINDOWS_VALIDATION_CLOSED',
    nextSlice: 'NEXT_SLICE_NOT_STARTED',
    migrationMaximums: [31, 32, 33],
    requiresClosure: true,
  },
];

function reliabilitySummary(reliability, p206iClosed = false) {
  const slices = reliability?.local_slice_status;
  if (
    slices?.A !== 'CLOSED' ||
    slices.B !== LOCAL_VERIFIED ||
    Object.keys(slices).sort().join(',') !== 'A,B,C,D,E,F,G,H,I' ||
    !RELIABILITY_SLICE_ORDER.every((slice) => [NOT_STARTED, IN_PROGRESS, LOCAL_VERIFIED].includes(slices[slice]))
  ) {
    return null;
  }
  return (
    RELIABILITY_MILESTONES.find((milestone) => {
      if (milestone.requiresClosure === true && !p206iClosed) return false;
      const activeIndex = RELIABILITY_SLICE_ORDER.indexOf(milestone.slice);
      return RELIABILITY_SLICE_ORDER.every((slice, index) => {
        const expected = index < activeIndex ? LOCAL_VERIFIED : index === activeIndex ? milestone.localStatus : NOT_STARTED;
        return slices[slice] === expected;
      });
    }) ?? null
  );
}

function p3Summary(execution) {
  const slices = execution?.local_slice_status;
  if (slices === undefined || Object.keys(slices).sort().join(',') !== '00,01,02,03,04,05,06' || slices['00'] !== 'IMPLEMENTED') {
    return null;
  }
  let currentSlice;
  let nextSlice;
  if (['IN_PROGRESS', 'IMPLEMENTED'].includes(slices['01']) && ['02', '03', '04', '05', '06'].every((slice) => slices[slice] === NOT_STARTED)) {
    currentSlice = slices['01'] === 'IMPLEMENTED' ? 'P3_01_IMPLEMENTED' : 'P3_01_IN_PROGRESS';
    nextSlice = 'P3_02_NOT_STARTED';
  } else if (
    slices['01'] === 'IMPLEMENTED' &&
    ['IN_PROGRESS', 'IMPLEMENTED'].includes(slices['02']) &&
    ['03', '04', '05', '06'].every((slice) => slices[slice] === NOT_STARTED)
  ) {
    currentSlice = slices['02'] === 'IMPLEMENTED' ? 'P3_02_IMPLEMENTED' : 'P3_02_IN_PROGRESS';
    nextSlice = 'P3_03_NOT_STARTED';
  } else if (
    slices['01'] === 'IMPLEMENTED' &&
    slices['02'] === 'IMPLEMENTED' &&
    ['IN_PROGRESS', 'IMPLEMENTED'].includes(slices['03']) &&
    ['04', '05', '06'].every((slice) => slices[slice] === NOT_STARTED)
  ) {
    currentSlice = slices['03'] === 'IMPLEMENTED' ? 'P3_03_IMPLEMENTED' : 'P3_03_IN_PROGRESS';
    nextSlice = 'P3_04_NOT_STARTED';
  } else if (
    slices['01'] === 'IMPLEMENTED' &&
    slices['02'] === 'IMPLEMENTED' &&
    slices['03'] === 'IMPLEMENTED' &&
    ['IN_PROGRESS', 'IMPLEMENTED'].includes(slices['04']) &&
    ['05', '06'].every((slice) => slices[slice] === NOT_STARTED)
  ) {
    currentSlice = slices['04'] === 'IMPLEMENTED' ? 'P3_04_IMPLEMENTED' : 'P3_04_IN_PROGRESS';
    nextSlice = 'P3_05_NOT_STARTED';
  } else if (
    slices['01'] === 'IMPLEMENTED' &&
    slices['02'] === 'IMPLEMENTED' &&
    slices['03'] === 'IMPLEMENTED' &&
    slices['04'] === 'IMPLEMENTED' &&
    ['IN_PROGRESS', 'IMPLEMENTED'].includes(slices['05']) &&
    slices['06'] === NOT_STARTED
  ) {
    currentSlice = slices['05'] === 'IMPLEMENTED' ? 'P3_05_IMPLEMENTED' : 'P3_05_IN_PROGRESS';
    nextSlice = 'P3_06_NOT_STARTED';
  } else if (['01', '02', '03', '04', '05'].every((slice) => slices[slice] === 'IMPLEMENTED') && ['IN_PROGRESS', 'IMPLEMENTED'].includes(slices['06'])) {
    currentSlice = slices['06'] === 'IMPLEMENTED' ? 'P3_LOCAL_IMPLEMENTED' : 'P3_06_IN_PROGRESS';
    nextSlice = 'P3_07_NOT_STARTED';
  } else {
    return null;
  }
  const restoreSchemaVersion = currentSlice.startsWith('P3_03') ? 35 : /^P3_(?:04|05|06|LOCAL)/u.test(currentSlice) ? 36 : 34;
  return {
    currentSlice,
    nextSlice,
    migrationMaximums: [restoreSchemaVersion],
    connectorVersions: [15],
    restoreSchemaVersion,
  };
}

function p4Summary(execution) {
  const slices = execution?.local_slice_status;
  const order = ['01', '02', '03', '04', '05', '06', '07', '08'];
  if (
    slices === undefined ||
    Object.keys(slices).sort().join(',') !== '00,01,02,03,04,05,06,07,08,09' ||
    slices['00'] !== 'IMPLEMENTED' ||
    ![NOT_STARTED, IN_PROGRESS].includes(slices['09']) ||
    !order.every((slice) => [NOT_STARTED, IN_PROGRESS, 'IMPLEMENTED'].includes(slices[slice]))
  )
    return null;
  if (slices['09'] === IN_PROGRESS) {
    if (!order.every((slice) => slices[slice] === 'IMPLEMENTED')) return null;
    return { currentSlice: 'P4_09_IN_PROGRESS', nextSlice: 'NEXT_SLICE_NOT_STARTED', restoreSchemaVersion: 42 };
  }
  const inProgress = order.findIndex((slice) => slices[slice] === IN_PROGRESS);
  const index = inProgress >= 0 ? inProgress : order.findLastIndex((slice) => slices[slice] === 'IMPLEMENTED');
  if (
    index < 0 ||
    order.some((name, position) => (position < index ? slices[name] !== 'IMPLEMENTED' : position > index ? slices[name] !== NOT_STARTED : false))
  )
    return null;
  const slice = order[index];
  const currentSlice = slice === '08' && slices['08'] === 'IMPLEMENTED' ? 'P4_LOCAL_IMPLEMENTED' : `P4_${slice}_${slices[slice]}`;
  const nextSlice = slice === '08' ? 'P4_09_NOT_STARTED' : `P4_${order[index + 1]}_NOT_STARTED`;
  const restoreSchemaVersion = [37, 38, 39, 40, 41, 42, 42, 42][index];
  return { currentSlice, nextSlice, restoreSchemaVersion };
}

export function canonicalStandingFromManifest(manifest, { p206iClosed = false } = {}) {
  const migrationMax = manifest.migration?.match(MIGRATION)?.[1] ?? 'INVALID';
  if (manifest.p6_execution?.local_slice_status !== undefined) {
    const p6 = p6Summary(manifest.p6_execution);
    return [
      p6?.currentSlice ?? 'INVALID_P6_EXECUTION',
      p6?.nextSlice ?? 'INVALID_P6_EXECUTION',
      `SAPILUME_GLOBAL_V1_0001_TO_${migrationMax}`,
      manifest.connector_contract,
    ].join(' / ');
  }
  const p5 = manifest.p5_execution === undefined ? null : p5Summary(manifest.p5_execution);
  const p4 = manifest.p4_execution === undefined ? null : p4Summary(manifest.p4_execution);
  const p3 = manifest.p3_execution === undefined ? null : p3Summary(manifest.p3_execution);
  const reliability = reliabilitySummary(manifest.p2_06_reliability, p206iClosed);
  const currentSlice =
    manifest.p5_execution === undefined
      ? (p4?.currentSlice ?? p3?.currentSlice ?? reliability?.currentSlice ?? manifest.current_slice)
      : (p5?.currentSlice ?? 'INVALID_P5_EXECUTION');
  const nextSlice =
    manifest.p5_execution === undefined
      ? (p4?.nextSlice ?? p3?.nextSlice ?? reliability?.nextSlice ?? manifest.next_slice)
      : (p5?.nextSlice ?? 'INVALID_P5_EXECUTION');
  return `${currentSlice} / ${nextSlice} / SAPILUME_GLOBAL_V1_0001_TO_${migrationMax} / ${manifest.connector_contract}`;
}

/** P6-00 advances only the baseline record; P5 remains the behavior candidate until P6-01. */
export function p6BaselineMatches(snapshot, manifest) {
  const baseline = manifest.p6_execution;
  if (
    baseline?.schemaVersion !== 'sapilume.p6-execution.v1' ||
    baseline.status !== 'P6_00_BASELINE_FROZEN' ||
    baseline.productExecutionRecord !== 'docs/p6-execution-record.md' ||
    baseline.product_commit !== snapshot.productHead ||
    baseline.product_parent_commit !== snapshot.productFirstParent?.(snapshot.productHead) ||
    baseline.product_tree !== snapshot.productTree?.(snapshot.productHead) ||
    baseline.blueprint_input_commit === undefined ||
    snapshot.isBlueprintAncestor?.(baseline.blueprint_input_commit) !== true ||
    baseline.product_execution_record_sha256 !== snapshot.productFileSha256?.(snapshot.productHead, baseline.productExecutionRecord)
  )
    return false;
  const descendants = snapshot.productCommitsSinceTested?.(manifest.current_product_head, snapshot.productHead);
  if (!Array.isArray(descendants) || descendants.length === 0) return false;
  let parent = manifest.current_product_head;
  for (const entry of descendants) {
    if (entry.parentCount !== 1 || snapshot.productFirstParent?.(entry.commit) !== parent) return false;
    parent = entry.commit;
  }
  return parent === snapshot.productHead;
}

function addError(errors, condition, message) {
  if (!condition) errors.push(message);
}

function projectsCurrentStanding(text, canonicalStanding) {
  const projections = [...text.matchAll(new RegExp(CURRENT_STANDING_PROJECTION.source, 'gu'))].map((match) => match[1]);
  return projections.length > 0 && projections.every((projection) => projection === canonicalStanding);
}

export function currentStandingBlock(manifest) {
  const migrationMaximum = manifest.migration?.match(MIGRATION)?.[1] ?? 'INVALID';
  return {
    schemaVersion:
      manifest.p6_execution?.local_slice_status !== undefined
        ? 'sapilume.current-standing.v9'
        : manifest.p5_execution !== undefined
          ? 'sapilume.current-standing.v8'
          : manifest.p4_execution === undefined
            ? 'sapilume.current-standing.v6'
            : 'sapilume.current-standing.v7',
    currentSlice: manifest.current_slice,
    nextSlice: manifest.next_slice,
    migrationRange: `0001-${migrationMaximum}`,
    connectorContract: manifest.connector_contract,
    localSliceStatus:
      manifest.p6_execution?.local_slice_status ??
      manifest.p5_execution?.local_slice_status ??
      manifest.p4_execution?.local_slice_status ??
      manifest.p3_execution?.local_slice_status ??
      null,
  };
}

function projectsCurrentStandingBlock(text, expected) {
  const blocks = [...text.matchAll(new RegExp(CURRENT_STANDING_BLOCK.source, CURRENT_STANDING_BLOCK.flags))];
  if (blocks.length !== 1) return false;
  try {
    const parsed = JSON.parse(blocks[0][1]);
    return JSON.stringify(parsed) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

export function validateRestoreSchemaClassification(binding, expectedSchemaVersion = 33) {
  const errors = [];
  if (binding === undefined || !/^[a-f0-9]{64}$/u.test(binding.expectedSha256 ?? '') || !/^[a-f0-9]{64}$/u.test(binding.sha256 ?? '')) {
    return ['portable restore schema classification binding is missing or malformed'];
  }
  addError(errors, binding.sha256 === binding.expectedSha256, 'portable restore schema classification digest drifted');
  const objects =
    binding.registry?.schema === 'P2_RESTORE_SCHEMA_CLASSIFICATION_V1' &&
    binding.registry.schemaVersion === expectedSchemaVersion &&
    Array.isArray(binding.registry.objects)
      ? binding.registry.objects
      : null;
  const designs = Array.isArray(binding.design) ? binding.design : [binding.design];
  if (objects === null || designs.length === 0 || designs.some((design) => typeof design !== 'string')) {
    errors.push('portable restore schema classification registry or design is malformed');
    return errors;
  }
  const names = new Set();
  for (const object of objects) {
    if (typeof object?.objectName !== 'string' || typeof object.category !== 'string' || names.has(object.objectName)) {
      errors.push('portable restore schema classification object set is malformed');
      return errors;
    }
    names.add(object.objectName);
  }
  for (const [category, startMarker, endMarker] of RESTORE_SCHEMA_CATEGORY_SECTIONS) {
    const sections = designs.flatMap((design) => {
      const start = design.indexOf(startMarker);
      const end = design.indexOf(endMarker, start + startMarker.length);
      return start < 0 || end < 0 ? [] : [design.slice(start, end)];
    });
    if (sections.length === 0) {
      errors.push(`portable restore design category section is missing: ${category}`);
      continue;
    }
    const section = sections.join('\n');
    const missing = objects
      .filter((object) => object.category === category && !section.includes(`\`${object.objectName}\``))
      .map((object) => object.objectName);
    if (missing.length > 0) errors.push(`portable restore design category drifted: ${category} missing ${missing.join(',')}`);
  }
  return errors;
}

function validWindowsRemoteCell(cell) {
  return (
    cell !== undefined &&
    Object.keys(cell).sort().join(',') === WINDOWS_REMOTE_CELL_FIELDS.join(',') &&
    ['PENDING', 'PASSED', 'FAILED'].includes(cell.status) &&
    (cell.status !== 'PENDING' || WINDOWS_REMOTE_CELL_FIELDS.filter((field) => field !== 'status').every((field) => cell[field] === null))
  );
}

export function validateWindowsValidationTopology(reliability) {
  const errors = [];
  errors.push(...validateP206IReleaseBoundary(reliability));

  const remote = reliability?.windows_remote_evidence;
  addError(
    errors,
    remote !== undefined && Object.keys(remote).sort().join(',') === 'full_x64_suites,orchestratorWorkflowId,shared_preflight',
    'Windows remote evidence must contain exactly orchestrator, shared preflight and x64 suites',
  );
  addError(errors, remote?.orchestratorWorkflowId === 'p2-windows-validation', 'Windows orchestrator workflow id drifted');
  const shared = remote?.shared_preflight;
  addError(errors, shared?.workflowId === 'p2-windows-shared-preflight', 'Windows shared preflight workflow id drifted');
  addError(
    errors,
    shared !== undefined && Object.keys(shared).sort().join(',') === 'workflowId,x64',
    'Windows shared preflight must contain exactly the x64 cell',
  );
  addError(errors, validWindowsRemoteCell(shared?.x64), 'Windows shared x64 has a malformed remote evidence cell');

  const suites = remote?.full_x64_suites;
  addError(
    errors,
    suites !== undefined && Object.keys(suites).sort().join(',') === [...WINDOWS_X64_SUITES].sort().join(','),
    'Windows full-suite denominator must contain exactly six Agent suites and Core lifecycle',
  );
  if (suites !== undefined) {
    for (const suite of WINDOWS_X64_SUITES) {
      addError(errors, suites[suite] !== undefined && Object.keys(suites[suite]).join(',') === 'x64', `${suite} must contain exactly one x64 cell`);
      const cell = suites[suite]?.x64;
      addError(errors, validWindowsRemoteCell(cell), `${suite} has a malformed remote evidence cell`);
    }
  }
  return errors;
}

export function validateP2Standing(snapshot) {
  const errors = [];
  const manifest = snapshot.manifest.status;
  const migrationMatch = manifest.migration?.match(MIGRATION);
  const migrationMax = migrationMatch ? Number(migrationMatch[1]) : undefined;
  const connectorMatch = manifest.connector_contract?.match(CONNECTOR);
  const connectorVersion = connectorMatch ? Number(connectorMatch[1]) : undefined;
  const p6Active = manifest.p6_execution?.local_slice_status !== undefined;
  const p6 = p6Active ? p6Summary(manifest.p6_execution) : null;
  const p5 = manifest.p5_execution === undefined ? null : p5Summary(manifest.p5_execution);
  const p5Active = manifest.p5_execution !== undefined;
  const p3 = manifest.p3_execution === undefined ? null : p3Summary(manifest.p3_execution);
  const p3Active = manifest.p3_execution !== undefined;
  const p4 = manifest.p4_execution === undefined ? null : p4Summary(manifest.p4_execution);
  const p4Active = manifest.p4_execution !== undefined;
  const iLocalVerified = manifest.p2_06_reliability?.local_slice_status?.I === LOCAL_VERIFIED;
  const closureErrors = iLocalVerified ? validateP206IClosurePredicateV3(snapshot) : [];
  const p206iClosed = iLocalVerified && closureErrors.length === 0;
  const reliability = manifest.p2_06_reliability === undefined ? undefined : reliabilitySummary(manifest.p2_06_reliability, p206iClosed);
  const canonicalStanding = canonicalStandingFromManifest(manifest, { p206iClosed });

  if (p6Active) {
    errors.push(...validateP6Execution(snapshot, manifest, p6, migrationMax, connectorVersion, validateRestoreSchemaClassification));
    addError(errors, p5?.currentSlice === 'P5_LOCAL_IMPLEMENTED', 'P6 does not preserve P5 local implementation and unfinished platform history');
    if (p5 !== null)
      errors.push(
        ...validateP5Execution(
          snapshot,
          {
            ...manifest,
            current_product_head: manifest.p6_execution.historical_p5_candidate,
            current_slice: p5.currentSlice,
            next_slice: p5.nextSlice,
          },
          p5,
          p5.restoreSchemaVersion,
          15,
          validateRestoreSchemaClassification,
          { historical: true },
        ),
      );
    addError(errors, p4 !== null && p3?.currentSlice === 'P3_LOCAL_IMPLEMENTED' && reliability !== null, 'P6 historical phase state is invalid');
  } else if (p5Active) {
    errors.push(...validateP5Execution(snapshot, manifest, p5, migrationMax, connectorVersion, validateRestoreSchemaClassification));
    addError(errors, p4 !== null, 'manifest P4 history is invalid');
    addError(errors, p3?.currentSlice === 'P3_LOCAL_IMPLEMENTED', 'manifest P3 history is not complete');
    addError(errors, reliability !== null, 'manifest P2 reliability history is invalid');
  } else if (p4Active) {
    addError(errors, p4 !== null, 'manifest P4 execution matrix is invalid');
    addError(errors, p3?.currentSlice === 'P3_LOCAL_IMPLEMENTED', 'manifest P3 history is not complete');
    addError(errors, reliability !== null, 'manifest P2 reliability history is invalid');
    if (p4 !== null) {
      addError(errors, manifest.current_slice === p4.currentSlice, 'manifest current_slice does not project the P4 execution matrix');
      addError(errors, manifest.next_slice === p4.nextSlice, 'manifest next_slice does not project the P4 execution matrix');
      addError(errors, migrationMax === p4.restoreSchemaVersion, 'active migrations do not match the P4 execution milestone');
      addError(errors, connectorVersion === 15, 'connector contract does not match the P4 execution milestone');
      addError(errors, manifest.p4_execution.productExecutionRecord === 'docs/p4-execution-record.md', 'P4 product execution record is not canonical');
      errors.push(
        ...validateRestoreSchemaClassification(
          {
            ...snapshot.restoreSchemaClassification,
            expectedSha256: manifest.p4_execution.restoreSchemaClassificationSha256,
          },
          p4.restoreSchemaVersion,
        ),
      );
    }
  } else if (p3Active) {
    addError(errors, p3 !== null, 'manifest P3 execution matrix is invalid');
    addError(errors, reliability !== null, 'manifest P2 reliability history is invalid');
    addError(
      errors,
      manifest.p2_06_reliability?.local_slice_status?.I === IN_PROGRESS,
      'manifest P2 reliability history no longer preserves its unclosed state',
    );
    if (p3 !== null) {
      addError(errors, manifest.current_slice === p3.currentSlice, 'manifest current_slice does not project the P3 execution matrix');
      addError(errors, manifest.next_slice === p3.nextSlice, 'manifest next_slice does not project the P3 execution matrix');
      addError(errors, p3.migrationMaximums.includes(migrationMax), 'active migrations do not match the P3 execution milestone');
      addError(errors, p3.connectorVersions.includes(connectorVersion), 'connector contract does not match the P3 execution milestone');
      if (p3.currentSlice === 'P3_LOCAL_IMPLEMENTED') {
        addError(errors, snapshot.manifest.next_step === P3_LOCAL_NEXT_STEP, 'manifest next_step does not project the first unfinished P3 boundary');
      }
      errors.push(
        ...validateRestoreSchemaClassification(
          {
            ...snapshot.restoreSchemaClassification,
            expectedSha256: manifest.p3_execution.restoreSchemaClassificationSha256,
          },
          p3.restoreSchemaVersion,
        ),
      );
    }
  } else if (manifest.p2_06_reliability === undefined) {
    addError(errors, manifest.next_slice === 'NEXT_SLICE_NOT_STARTED', 'manifest next_slice is stale');
  } else {
    addError(errors, reliability !== null, 'manifest reliability matrix is invalid');
    if (reliability !== null) {
      addError(errors, manifest.current_slice === reliability.currentSlice, 'manifest current_slice does not project the reliability matrix');
      addError(errors, manifest.next_slice === reliability.nextSlice, 'manifest next_slice does not project the reliability matrix');
      addError(errors, reliability.migrationMaximums.includes(migrationMax), 'active migrations do not match the reliability matrix milestone');
    }
  }
  if (manifest.p2_06_reliability?.local_slice_status?.I === IN_PROGRESS) {
    errors.push(...validateWindowsValidationTopology(manifest.p2_06_reliability));
  }
  errors.push(...closureErrors);
  if (!p3Active && manifest.p2_06_reliability?.local_slice_status?.D !== undefined && manifest.p2_06_reliability.local_slice_status.D !== NOT_STARTED) {
    errors.push(
      ...validateRestoreSchemaClassification({
        ...snapshot.restoreSchemaClassification,
        expectedSha256: manifest.p2_06_reliability.restoreSchemaClassificationSha256,
      }),
    );
  }
  const projectedCurrentSlice =
    p6?.currentSlice ?? p5?.currentSlice ?? p4?.currentSlice ?? p3?.currentSlice ?? reliability?.currentSlice ?? manifest.current_slice;
  addError(errors, manifest.phase?.includes(projectedCurrentSlice), 'manifest phase does not project current_slice');
  addError(errors, manifest.product_source?.includes(projectedCurrentSlice), 'manifest product_source does not project current_slice');
  addError(errors, migrationMax !== undefined, 'manifest migration range is invalid');
  addError(errors, connectorVersion !== undefined, 'manifest connector contract is invalid');
  addError(
    errors,
    snapshot.productHead.startsWith(manifest.current_product_head) ||
      (p6 !== null &&
        manifest.p6_execution?.local_slice_status?.['07'] === 'IMPLEMENTED' &&
        productDocumentationDescendant(snapshot, manifest.current_product_head, 'docs/p6-execution-record.md')) ||
      (!p6Active &&
        p5 !== null &&
        manifest.p5_execution?.local_slice_status?.['08'] === 'IMPLEMENTED' &&
        productDocumentationDescendant(snapshot, manifest.current_product_head, 'docs/p5-execution-record.md')) ||
      p6BaselineMatches(snapshot, manifest),
    'manifest current_product_head does not match the product repository',
  );
  if (migrationMax !== undefined) {
    addError(
      errors,
      snapshot.migrationIds.join(',') === Array.from({ length: migrationMax }, (_, index) => index + 1).join(','),
      `active migrations are not the consecutive 0001-${String(migrationMax).padStart(4, '0')} range`,
    );
  }
  if (connectorVersion !== undefined) {
    addError(errors, snapshot.connectorVersion === connectorVersion, 'canonical connector contract does not match the product repository');
  }
  const connectorRuntime = snapshot.connectorRuntime;
  addError(
    errors,
    connectorRuntime !== undefined &&
      connectorRuntime.sharedContract.includes('AGENT_CONNECTOR_CONTRACT_VERSION') &&
      connectorRuntime.genericRoutes.includes("'/internal/v2/connector/events'") &&
      connectorRuntime.codexHook.includes('@sapilume/agent-connector-bridge/core-client') &&
      connectorRuntime.codexHook.includes('client.event(') &&
      connectorRuntime.claudeCodeHook.includes('@sapilume/agent-connector-bridge/core-client') &&
      connectorRuntime.claudeCodeHook.includes('client.event(') &&
      !Object.values(connectorRuntime).some((source) => /@sapilume\/contracts\/connector-contract|codex-v13|internal\/v1|\bv13\b/u.test(source)),
    'connector vNext runtime is incomplete or retains a v13 compatibility path',
  );

  for (const [name, text] of Object.entries(snapshot.currentDocuments)) {
    const currentText = text
      .replaceAll(POINT_IN_TIME, '')
      .split('\n')
      .filter((line) => !line.includes('必须失败'))
      .join('\n');
    addError(errors, projectsCurrentStanding(currentText, canonicalStanding), `${name} does not project the canonical standing from its current projection`);
    if (p3Active) {
      addError(
        errors,
        projectsCurrentStandingBlock(currentText, currentStandingBlock(manifest)),
        `${name} does not contain the exact structured current standing block`,
      );
    }
    addError(
      errors,
      !/P2_01C_WORKTREE_PAUSED|P2-01C[^\n]{0,40}(?:暂停|在途)|0001[^\n]{0,20}0011/u.test(currentText),
      `${name} contains a stale current standing outside a point-in-time block`,
    );
  }

  for (const [name, text] of Object.entries(snapshot.historicalDocuments)) {
    addError(errors, text.includes(SUPERSEDED_MARKER), `${name} lacks a visible superseded marker`);
  }

  for (const [name, text] of Object.entries(snapshot.closureReferenceDocuments ?? {})) {
    addError(
      errors,
      text.includes('P2_06I_CLOSURE_PREDICATE_V3') && !text.includes('P2_06I_CLOSURE_PREDICATE_V2'),
      `${name} does not reference only P2_06I_CLOSURE_PREDICATE_V3`,
    );
  }

  return errors;
}
