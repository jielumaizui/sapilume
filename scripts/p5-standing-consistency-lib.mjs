const NOT_STARTED = 'NOT_STARTED';
const IN_PROGRESS = 'IN_PROGRESS';
const IMPLEMENTED = 'IMPLEMENTED';
const P5_LOCAL_SLICES = ['01', '02', '03', '04', '05', '06', '07', '08'];
const P5_MIGRATIONS = ['P5-M1', 'P5-M2', 'P5-M3', 'P5-M4', 'P5-M5', 'P5-M6', 'P5-M7', 'P5-M8', 'P5-M9', 'P5-M10'];
const P5_REQUIRED_MIGRATIONS = new Set(['P5-M1', 'P5-M2', 'P5-M8', 'P5-M9', 'P5-M10']);
const P5_TRACKS = ['platform', 'synthetic_remote', 'real_remote', 'real_user'];
const P5_TRACK_STATUSES = ['NOT_AUTHORIZED', NOT_STARTED, IN_PROGRESS, 'PASSED', 'FAILED', 'BLOCKED'];
const EXECUTION_RECORD_PATHS = new Set(['docs/p5-execution-record.md', 'docs/p6-execution-record.md']);

function withoutCurrentStanding(text) {
  if (typeof text !== 'string') return null;
  const heading = /^> 当前执行投影：[^\r\n]*(?:\r?\n|$)/gmu;
  const block = /<!-- SAPILUME_CURRENT_STANDING_BEGIN -->[\s\S]*?<!-- SAPILUME_CURRENT_STANDING_END -->/gu;
  if ([...text.matchAll(heading)].length !== 1 || [...text.matchAll(block)].length !== 1) return null;
  return text.replace(heading, '').replace(block, '');
}

function firstParentCommits(snapshot, ancestor, descendant) {
  if (typeof snapshot.productCommitsSinceTested !== 'function') return null;
  try {
    const commits = snapshot.productCommitsSinceTested(ancestor, descendant);
    if (!Array.isArray(commits) || commits.length === 0) return null;
    let previous = ancestor;
    for (const { commit, parentCount } of commits) {
      if (parentCount !== 1 || snapshot.productFirstParent?.(commit) !== previous) return null;
      previous = commit;
    }
    return previous === descendant ? commits : null;
  } catch {
    return null;
  }
}

export function productDocumentationDescendant(snapshot, candidate, executionRecordPath) {
  if (!EXECUTION_RECORD_PATHS.has(executionRecordPath)) return false;
  if (snapshot.productHead === candidate) return true;
  if (typeof snapshot.productFileText !== 'function') return false;
  const commits = firstParentCommits(snapshot, candidate, snapshot.productHead);
  if (commits === null) return false;
  const documentationPaths = new Set([executionRecordPath, 'README.md', 'AGENTS.md']);
  let previous = candidate;
  try {
    for (const { commit, paths } of commits) {
      if (!Array.isArray(paths) || paths.length === 0) return false;
      for (const path of paths) {
        if (!documentationPaths.has(path)) return false;
        const before = snapshot.productFileText(previous, path);
        const after = snapshot.productFileText(commit, path);
        if (path === executionRecordPath) {
          if (typeof before !== 'string' || typeof after !== 'string' || !after.startsWith(before) || after.length === before.length) return false;
        } else {
          const original = withoutCurrentStanding(before);
          if (original === null || original !== withoutCurrentStanding(after)) return false;
        }
      }
      previous = commit;
    }
    return true;
  } catch {
    return false;
  }
}

function firstParentDescendant(snapshot, ancestor, descendant) {
  return firstParentCommits(snapshot, ancestor, descendant) !== null;
}

function addError(errors, condition, message) {
  if (!condition) errors.push(message);
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

function fullCommit(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
}

function sha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function p509Status(execution) {
  const tracks = execution?.p5_09_tracks;
  if (tracks === undefined || Object.keys(tracks).sort().join(',') !== [...P5_TRACKS].sort().join(',')) return null;
  const statuses = P5_TRACKS.map((track) => tracks[track]?.status);
  if (!statuses.every((status) => P5_TRACK_STATUSES.includes(status))) return null;
  if (statuses.every((status) => status === NOT_STARTED || status === 'NOT_AUTHORIZED')) return NOT_STARTED;
  return statuses.every((status) => status === 'PASSED') ? IMPLEMENTED : IN_PROGRESS;
}

export function p5Summary(execution) {
  const slices = execution?.local_slice_status;
  const migrationAfterSlice = execution?.migration_after_slice;
  const p509 = p509Status(execution);
  if (
    execution?.schemaVersion !== 'sapilume.p5-execution.v1' ||
    slices === undefined ||
    Object.keys(slices).sort().join(',') !== '00,01,02,03,04,05,06,07,08,09' ||
    slices['00'] !== IMPLEMENTED ||
    p509 === null ||
    slices['09'] !== p509 ||
    !P5_LOCAL_SLICES.every((slice) => [NOT_STARTED, IN_PROGRESS, IMPLEMENTED].includes(slices[slice])) ||
    migrationAfterSlice === undefined ||
    Object.keys(migrationAfterSlice).sort().join(',') !== '00,01,02,03,04,05,06,07,08'
  )
    return null;

  const active = P5_LOCAL_SLICES.filter((slice) => slices[slice] !== NOT_STARTED);
  if (active.length === 0 || active.filter((slice) => slices[slice] === IN_PROGRESS).length > 1) return null;
  const lastActiveIndex = P5_LOCAL_SLICES.indexOf(active.at(-1));
  if (
    P5_LOCAL_SLICES.some((slice, index) =>
      index < lastActiveIndex ? slices[slice] !== IMPLEMENTED : index > lastActiveIndex ? slices[slice] !== NOT_STARTED : false,
    )
  )
    return null;

  const lastLocalSlice = P5_LOCAL_SLICES[lastActiveIndex];
  if (lastLocalSlice !== '08' && slices['09'] !== NOT_STARTED) return null;
  if (lastLocalSlice === '08' && slices['08'] !== IMPLEMENTED && slices['09'] !== NOT_STARTED) return null;
  const schemaSlice =
    slices[lastLocalSlice] === IMPLEMENTED || (lastLocalSlice === '06' && migrationAfterSlice['06'] !== null)
      ? lastLocalSlice
      : lastActiveIndex === 0
        ? '00'
        : P5_LOCAL_SLICES[lastActiveIndex - 1];
  const repairMigration = ['P5-M10', 'P5-M9'].map((id) => execution.migration_version_by_logical_id?.[id]).find((entry) => entry?.status === 'APPLIED');
  const restoreSchemaVersion = repairMigration?.status === 'APPLIED' ? repairMigration.version : migrationAfterSlice[schemaSlice];
  if (!Number.isInteger(restoreSchemaVersion) || restoreSchemaVersion < 43) return null;

  if (lastLocalSlice === '08' && slices['08'] === IMPLEMENTED) {
    if (slices['09'] === IMPLEMENTED) {
      return { currentSlice: 'P5_09_COMPLETE', nextSlice: 'NEXT_SLICE_NOT_STARTED', restoreSchemaVersion };
    }
    return {
      currentSlice: 'P5_LOCAL_IMPLEMENTED',
      nextSlice: slices['09'] === IN_PROGRESS ? 'P5_09_IN_PROGRESS' : 'P5_09_NOT_STARTED',
      restoreSchemaVersion,
    };
  }
  if (lastLocalSlice === '08') {
    return { currentSlice: 'P5_08_IN_PROGRESS', nextSlice: 'P5_09_NOT_STARTED', restoreSchemaVersion };
  }
  return {
    currentSlice: `P5_${lastLocalSlice}_${slices[lastLocalSlice]}`,
    nextSlice: `P5_${P5_LOCAL_SLICES[lastActiveIndex + 1]}_NOT_STARTED`,
    restoreSchemaVersion,
  };
}

function validateP5Migrations(execution, summary, migrationMax) {
  const errors = [];
  const entries = execution?.migration_version_by_logical_id;
  addError(errors, exactKeys(entries, P5_MIGRATIONS), 'P5 logical migration ledger must contain exactly P5-M1 through P5-M10');
  if (!exactKeys(entries, P5_MIGRATIONS)) return errors;

  const applied = [];
  for (const logicalId of P5_MIGRATIONS) {
    const entry = entries[logicalId];
    addError(errors, exactKeys(entry, ['status', 'version', 'slice', 'covered_by']), `${logicalId} ledger entry is malformed`);
    if (!exactKeys(entry, ['status', 'version', 'slice', 'covered_by'])) continue;
    addError(errors, ['PENDING', 'APPLIED', 'OMITTED'].includes(entry.status), `${logicalId} status is invalid`);
    if (entry.status === 'PENDING') {
      addError(errors, entry.version === null && entry.slice === null && entry.covered_by === null, `${logicalId} pending migration is allocated`);
    } else if (entry.status === 'APPLIED') {
      addError(errors, Number.isInteger(entry.version) && entry.version >= 43, `${logicalId} applied migration version is invalid`);
      addError(
        errors,
        ['P5-M9', 'P5-M10'].includes(logicalId)
          ? entry.slice === '09' && execution.local_slice_status['09'] !== NOT_STARTED
          : P5_LOCAL_SLICES.includes(entry.slice),
        `${logicalId} applied migration slice is invalid`,
      );
      addError(errors, entry.covered_by === null, `${logicalId} applied migration has covered_by`);
      if (Number.isInteger(entry.version)) applied.push(entry.version);
    } else if (entry.status === 'OMITTED') {
      addError(errors, !P5_REQUIRED_MIGRATIONS.has(logicalId), `${logicalId} is mandatory and cannot be omitted`);
      addError(errors, entry.version === null && P5_LOCAL_SLICES.includes(entry.slice), `${logicalId} omitted migration allocation is invalid`);
      addError(errors, typeof entry.covered_by === 'string' && entry.covered_by.length > 0, `${logicalId} omitted migration lacks covered_by`);
    }
  }
  const uniqueApplied = [...new Set(applied)].sort((left, right) => left - right);
  addError(errors, uniqueApplied.length === applied.length, 'P5 migration versions are duplicated');
  addError(
    errors,
    uniqueApplied.join(',') === Array.from({ length: Math.max(0, migrationMax - 42) }, (_, index) => index + 43).join(','),
    'P5 applied migration versions are not the exact consecutive active suffix',
  );

  const after = execution.migration_after_slice;
  addError(errors, after['00'] === 42, 'P5 migration_after_slice 00 must preserve schema 0042');
  let expected = 42;
  for (const slice of P5_LOCAL_SLICES) {
    const status = execution.local_slice_status[slice];
    const versions = P5_MIGRATIONS.map((logicalId) => entries[logicalId])
      .filter((entry) => entry.status === 'APPLIED' && entry.slice === slice)
      .map((entry) => entry.version);
    if (versions.length > 0) expected = Math.max(expected, ...versions);
    if (status === IMPLEMENTED || (slice === '06' && status === IN_PROGRESS && execution.local_slice_receipts?.['06A'] !== undefined)) {
      addError(errors, after[slice] === expected, `P5 migration_after_slice ${slice} does not match its recorded schema`);
    } else {
      addError(errors, after[slice] === null, `P5 future migration_after_slice ${slice} must remain null`);
      for (const logicalId of P5_MIGRATIONS) {
        addError(errors, entries[logicalId].slice !== slice, `${logicalId} terminates in unfinished slice ${slice}`);
      }
    }
  }
  addError(errors, summary === null || summary.restoreSchemaVersion === migrationMax, 'active migrations do not match the P5 execution milestone');
  return errors;
}

function validateP5Tracks(execution, snapshot, currentProductHead) {
  const errors = [];
  const seenEvidence = new Map();
  let passedIdentity = null;
  for (const trackName of P5_TRACKS) {
    const track = execution.p5_09_tracks?.[trackName];
    addError(
      errors,
      exactKeys(track, ['status', 'tested_product_commit', 'tested_product_tree', 'blueprint_input_commit', 'evidence_refs']),
      `P5-09 ${trackName} track is malformed`,
    );
    if (!exactKeys(track, ['status', 'tested_product_commit', 'tested_product_tree', 'blueprint_input_commit', 'evidence_refs'])) continue;
    addError(errors, P5_TRACK_STATUSES.includes(track.status), `P5-09 ${trackName} status is invalid`);
    const dormant = track.status === NOT_STARTED || track.status === 'NOT_AUTHORIZED';
    if (dormant) {
      addError(
        errors,
        track.tested_product_commit === null &&
          track.tested_product_tree === null &&
          track.blueprint_input_commit === null &&
          Array.isArray(track.evidence_refs) &&
          track.evidence_refs.length === 0,
        `P5-09 ${trackName} dormant track contains borrowed evidence`,
      );
      continue;
    }
    addError(errors, fullCommit(track.tested_product_commit), `P5-09 ${trackName} product commit is invalid`);
    addError(errors, fullCommit(track.tested_product_tree), `P5-09 ${trackName} product tree is invalid`);
    addError(errors, fullCommit(track.blueprint_input_commit), `P5-09 ${trackName} blueprint input is invalid`);
    addError(errors, track.tested_product_commit === currentProductHead, `P5-09 ${trackName} must use the current P5-09 candidate`);
    addError(
      errors,
      fullCommit(track.blueprint_input_commit) && snapshot.isBlueprintAncestor?.(track.blueprint_input_commit) === true,
      `P5-09 ${trackName} blueprint input is not in the current history`,
    );
    addError(errors, Array.isArray(track.evidence_refs) && track.evidence_refs.length > 0, `P5-09 ${trackName} lacks evidence refs`);
    if (fullCommit(track.tested_product_commit) && fullCommit(track.tested_product_tree)) {
      addError(
        errors,
        snapshot.productTree?.(track.tested_product_commit) === track.tested_product_tree,
        `P5-09 ${trackName} product tree does not match its commit`,
      );
    }
    for (const ref of track.evidence_refs ?? []) {
      addError(errors, typeof ref === 'string' && snapshot.p5EvidenceExists?.(ref) === true, `P5-09 ${trackName} evidence ref is missing: ${String(ref)}`);
      if (seenEvidence.has(ref)) errors.push(`P5-09 ${trackName} reuses ${seenEvidence.get(ref)} evidence: ${ref}`);
      else seenEvidence.set(ref, trackName);
    }
    if (track.status === 'PASSED') {
      const identity = `${track.tested_product_commit}/${track.tested_product_tree}/${track.blueprint_input_commit}`;
      if (passedIdentity === null) passedIdentity = identity;
      else addError(errors, identity === passedIdentity, 'P5-09 passed tracks do not share one exact candidate identity');
    }
  }
  return errors;
}

export function validateP5Execution(
  snapshot,
  manifest,
  summary,
  migrationMax,
  connectorVersion,
  validateRestoreSchemaClassification,
  { historical = false } = {},
) {
  const errors = [];
  const execution = manifest.p5_execution;
  const fields = [
    'schemaVersion',
    'entry_gate',
    'baseline',
    'local_slice_status',
    'local_slice_receipts',
    'migration_version_by_logical_id',
    'migration_after_slice',
    'connector_contract',
    'restoreSchemaClassificationSha256',
    'productExecutionRecord',
    'p5_09_tracks',
  ];
  addError(errors, exactKeys(execution, fields), 'manifest P5 execution object has noncanonical fields');
  addError(errors, summary !== null, 'manifest P5 execution matrix is invalid');
  addError(
    errors,
    execution?.connector_contract === 'CONNECTOR_V15' && connectorVersion === 15,
    'connector contract does not match the P5 execution milestone',
  );
  addError(errors, execution?.productExecutionRecord === 'docs/p5-execution-record.md', 'P5 product execution record is not canonical');

  for (const name of ['productReadme', 'productAgents', 'blueprintReadme', 'blueprintAgents', 'domainLanguage']) {
    if (historical) continue;
    const document = snapshot.currentDocuments?.[name];
    if (typeof document !== 'string') continue;
    const currentHeader = document.split(/\r?\n/u).slice(0, 12).join('\n');
    addError(
      errors,
      currentHeader.includes(`当前P5-09平台轨状态：\`${execution.p5_09_tracks?.platform?.status}\``),
      `${name} current platform summary does not match the manifest`,
    );
    if (name.startsWith('blueprint') || name === 'domainLanguage') {
      addError(
        errors,
        currentHeader.includes(`当前产品行为候选为\`${manifest.current_product_head}\``),
        `${name} current candidate summary does not match the manifest`,
      );
    }
  }

  const gate = execution?.entry_gate;
  addError(
    errors,
    exactKeys(gate, ['disposition', 'p4_candidate_product_commit', 'p4_candidate_product_tree']) &&
      ['CLOSED_EXACT_SHA', 'SUPERSEDED_BY_USER'].includes(gate.disposition) &&
      fullCommit(gate.p4_candidate_product_commit) &&
      fullCommit(gate.p4_candidate_product_tree),
    'P5 entry gate is malformed',
  );
  addError(
    errors,
    gate?.p4_candidate_product_commit === manifest.p4_execution?.platform_validation?.testedProductCommit,
    'P5 entry gate does not preserve the exact P4 candidate',
  );
  addError(
    errors,
    gate?.p4_candidate_product_tree === manifest.p4_execution?.platform_validation?.testedProductTree,
    'P5 entry gate does not preserve the exact P4 candidate tree',
  );

  const baseline = execution?.baseline;
  addError(
    errors,
    exactKeys(baseline, ['product_parent_commit', 'product_parent_tree', 'blueprint_input_commit', 'provider_snapshot_sha256']) &&
      fullCommit(baseline.product_parent_commit) &&
      fullCommit(baseline.product_parent_tree) &&
      fullCommit(baseline.blueprint_input_commit) &&
      sha256(baseline.provider_snapshot_sha256),
    'P5 baseline is malformed',
  );
  if (fullCommit(baseline?.product_parent_commit) && fullCommit(baseline?.product_parent_tree)) {
    addError(
      errors,
      snapshot.productTree?.(baseline.product_parent_commit) === baseline.product_parent_tree,
      'P5 baseline product tree does not match its commit',
    );
  }
  if (fullCommit(baseline?.blueprint_input_commit)) {
    addError(
      errors,
      snapshot.isBlueprintAncestor?.(baseline.blueprint_input_commit) === true,
      'P5 baseline blueprint input is not in the current first-parent history',
    );
  }

  const receipts = execution?.local_slice_receipts;
  const implemented = P5_LOCAL_SLICES.filter((slice) => execution?.local_slice_status?.[slice] === IMPLEMENTED);
  const has06A = receipts?.['06A'] !== undefined;
  const recorded = implemented.flatMap((slice) => (slice === '06' ? ['06A', '06'] : [slice]));
  if (execution?.local_slice_status?.['06'] === IN_PROGRESS && has06A) recorded.push('06A');
  addError(errors, exactKeys(receipts, recorded), 'P5 local slice receipts do not match the implemented prefix');
  let parent = baseline?.product_parent_commit;
  if (exactKeys(receipts, recorded)) {
    for (const slice of recorded) {
      const receipt = receipts[slice];
      const receiptFields = [
        'parent_product_commit',
        'resulting_product_commit',
        'tested_product_tree',
        'blueprint_input_commit',
        'product_execution_record_sha256',
      ];
      addError(errors, exactKeys(receipt, receiptFields), `P5-${slice} local slice receipt is malformed`);
      if (!exactKeys(receipt, receiptFields)) continue;
      addError(
        errors,
        receipt.parent_product_commit === parent || (slice === '08' && firstParentDescendant(snapshot, parent, receipt.parent_product_commit)),
        `P5-${slice} parent does not continue the prior slice`,
      );
      addError(
        errors,
        snapshot.productFirstParent?.(receipt.resulting_product_commit) === receipt.parent_product_commit,
        `P5-${slice} result is not the direct first-parent successor`,
      );
      addError(
        errors,
        snapshot.productTree?.(receipt.resulting_product_commit) === receipt.tested_product_tree,
        `P5-${slice} tested tree does not match its result commit`,
      );
      addError(
        errors,
        fullCommit(receipt.blueprint_input_commit) && snapshot.isBlueprintAncestor?.(receipt.blueprint_input_commit) === true,
        `P5-${slice} blueprint input is invalid`,
      );
      if (slice === '01')
        addError(errors, receipt.blueprint_input_commit === baseline?.blueprint_input_commit, 'P5-01 blueprint input does not match the frozen baseline');
      addError(errors, sha256(receipt.product_execution_record_sha256), `P5-${slice} execution-record digest is malformed`);
      addError(
        errors,
        snapshot.productFileSha256?.(receipt.resulting_product_commit, execution.productExecutionRecord) === receipt.product_execution_record_sha256,
        `P5-${slice} execution-record digest does not match the committed product record`,
      );
      parent = receipt.resulting_product_commit;
    }
  }
  if (recorded.length > 0)
    addError(
      errors,
      manifest.current_product_head === parent ||
        (execution?.local_slice_status?.['09'] !== NOT_STARTED && firstParentDescendant(snapshot, parent, manifest.current_product_head)),
      'manifest current_product_head does not continue the latest P5 local result',
    );

  errors.push(...validateP5Migrations(execution, summary, migrationMax));
  errors.push(...validateP5Tracks(execution, snapshot, manifest.current_product_head));
  if (summary !== null) {
    addError(errors, manifest.current_slice === summary.currentSlice, 'manifest current_slice does not project the P5 execution matrix');
    addError(errors, manifest.next_slice === summary.nextSlice, 'manifest next_slice does not project the P5 execution matrix');
    if (!historical)
      errors.push(
        ...validateRestoreSchemaClassification(
          { ...snapshot.restoreSchemaClassification, expectedSha256: execution.restoreSchemaClassificationSha256 },
          summary.restoreSchemaVersion,
        ),
      );
  }
  return errors;
}
