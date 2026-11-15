import { productDocumentationDescendant } from './p5-standing-consistency-lib.mjs';

const ORDER = ['00', '01', '02A', '02B', '03', '04', '05', '06', '07'];
const STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'IMPLEMENTED'];
const commitId = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);

export function p6Summary(execution) {
  const slices = execution?.local_slice_status;
  const migrations = execution?.migration_after_slice;
  if (
    execution?.schemaVersion !== 'sapilume.p6-execution.v2' ||
    slices === undefined ||
    migrations === undefined ||
    Object.keys(slices).sort().join(',') !== [...ORDER].sort().join(',') ||
    Object.keys(migrations).sort().join(',') !== [...ORDER].sort().join(',') ||
    slices['00'] !== 'IMPLEMENTED' ||
    migrations['00'] !== 52
  )
    return null;
  let current = '00';
  let schema = 52;
  let unfinished = false;
  for (const slice of ORDER.slice(1)) {
    const status = slices[slice];
    if (!STATUSES.includes(status) || (unfinished && status !== 'NOT_STARTED')) return null;
    if (status === 'IMPLEMENTED') {
      if (!Number.isInteger(migrations[slice]) || migrations[slice] < schema) return null;
      schema = migrations[slice];
      current = slice;
    } else {
      if (migrations[slice] !== null) return null;
      if (status === 'IN_PROGRESS') current = slice;
      unfinished = true;
    }
  }
  if (current === '00' || schema < 53) return null;
  const repairs = execution.repair_candidates ?? [];
  if (!Array.isArray(repairs) || (repairs.length > 0 && slices['07'] !== 'IMPLEMENTED')) return null;
  let connector = ORDER.indexOf(current) >= ORDER.indexOf('03') && slices['03'] === 'IMPLEMENTED' ? 16 : 15;
  for (const repair of repairs) {
    if (repair?.migration_version !== undefined) {
      if (!Number.isSafeInteger(repair.migration_version) || repair.migration_version < schema) return null;
      schema = repair.migration_version;
    }
    if (repair?.connector_version !== undefined) {
      if (!Number.isSafeInteger(repair.connector_version) || repair.connector_version < connector) return null;
      connector = repair.connector_version;
    }
  }
  return {
    currentSlice: current === '07' && slices['07'] === 'IMPLEMENTED' ? 'P6_LOCAL_IMPLEMENTED' : `P6_${current}_${slices[current]}`,
    nextSlice: current === '07' ? 'P6_EXTERNAL_EVIDENCE_IN_PROGRESS' : `P6_${ORDER[ORDER.indexOf(current) + 1]}_NOT_STARTED`,
    restoreSchemaVersion: schema,
    connectorVersion: connector,
  };
}

export function validateP6Execution(snapshot, manifest, summary, migrationMax, connectorVersion, validateClassification) {
  const errors = [];
  const execution = manifest.p6_execution;
  const check = (condition, message) => {
    if (!condition) errors.push(message);
  };
  check(summary !== null, 'manifest P6 execution matrix is invalid');
  check(execution?.productExecutionRecord === 'docs/p6-execution-record.md', 'P6 product execution record is not canonical');
  check(commitId(execution?.historical_p5_candidate), 'P6 historical P5 candidate is invalid');
  const baseline = execution?.baseline;
  check(baseline?.status === 'P6_00_BASELINE_FROZEN' && commitId(baseline.product_commit), 'P6 baseline identity is invalid');
  let parent = baseline?.product_commit;
  for (const slice of ORDER.slice(1)) {
    const receipt = execution?.local_slice_receipts?.[slice];
    if (execution?.local_slice_status?.[slice] !== 'IMPLEMENTED') {
      check(receipt === undefined, `P6-${slice} unfinished slice contains a receipt`);
      continue;
    }
    check(receipt !== undefined, `P6-${slice} lacks its local receipt`);
    if (receipt === undefined) continue;
    check(receipt.product_parent_commit === parent, `P6-${slice} does not continue the previous slice`);
    check(
      commitId(receipt.resulting_product_commit) &&
        commitId(receipt.tested_product_tree) &&
        commitId(receipt.blueprint_input_commit) &&
        /^[a-f0-9]{64}$/u.test(receipt.product_execution_record_sha256 ?? ''),
      `P6-${slice} product or record identity is invalid`,
    );
    if (!commitId(receipt.resulting_product_commit)) continue;
    check(snapshot.productFirstParent?.(receipt.resulting_product_commit) === parent, `P6-${slice} first parent is invalid`);
    check(snapshot.productTree?.(receipt.resulting_product_commit) === receipt.tested_product_tree, `P6-${slice} tree is invalid`);
    check(snapshot.isBlueprintAncestor?.(receipt.blueprint_input_commit) === true, `P6-${slice} blueprint input is invalid`);
    check(
      snapshot.productFileSha256?.(receipt.resulting_product_commit, execution.productExecutionRecord) === receipt.product_execution_record_sha256,
      `P6-${slice} execution record does not match its commit`,
    );
    parent = receipt.resulting_product_commit;
  }
  const repairs = execution?.repair_candidates ?? [];
  check(Array.isArray(repairs), 'P6 repair candidates must be an ordered array');
  if (Array.isArray(repairs)) {
    for (const receipt of repairs) {
      check(execution.local_slice_status?.['07'] === 'IMPLEMENTED', 'P6 repair candidate precedes local implementation');
      if (
        !commitId(receipt?.product_parent_commit) ||
        !commitId(receipt?.resulting_product_commit) ||
        !commitId(receipt?.product_tree) ||
        !commitId(receipt?.blueprint_input_commit) ||
        !/^[a-f0-9]{64}$/u.test(receipt?.product_execution_record_sha256 ?? '')
      ) {
        check(false, 'P6 repair candidate identity is invalid');
        continue;
      }
      check(
        productDocumentationDescendant({ ...snapshot, productHead: receipt.product_parent_commit }, parent, execution.productExecutionRecord),
        'P6 repair candidate does not continue the previous candidate through documentation only',
      );
      if (receipt.kind === 'REVIEWED_BRANCH_CONSOLIDATION') {
        const parents = snapshot.productParents?.(receipt.resulting_product_commit);
        check(
          receipt.product_parent_commit === parent &&
            commitId(receipt.main_parent_commit) &&
            receipt.main_parent_commit !== parent &&
            Array.isArray(parents) &&
            parents.length === 2 &&
            parents[0] === receipt.main_parent_commit &&
            parents[1] === parent &&
            snapshot.productFirstParent?.(receipt.resulting_product_commit) === receipt.main_parent_commit,
          'P6 consolidation must bind the exact main first parent and previous candidate second parent',
        );
      } else {
        check(receipt.kind === undefined, 'P6 repair candidate kind is invalid');
        const commits = snapshot.productCommitsSinceTested?.(receipt.product_parent_commit, receipt.resulting_product_commit);
        check(
          Array.isArray(commits) &&
            commits.length === 1 &&
            commits[0].commit === receipt.resulting_product_commit &&
            commits[0].parentCount === 1 &&
            snapshot.productFirstParent?.(receipt.resulting_product_commit) === receipt.product_parent_commit,
          'P6 repair candidate is not one direct non-merge commit',
        );
      }
      check(snapshot.productTree?.(receipt.resulting_product_commit) === receipt.product_tree, 'P6 repair candidate tree is invalid');
      check(snapshot.isBlueprintAncestor?.(receipt.blueprint_input_commit) === true, 'P6 repair candidate blueprint input is invalid');
      check(
        snapshot.productFileSha256?.(receipt.resulting_product_commit, execution.productExecutionRecord) === receipt.product_execution_record_sha256,
        'P6 repair execution record does not match its commit',
      );
      parent = receipt.resulting_product_commit;
    }
  }
  check(parent === manifest.current_product_head, 'current product candidate does not match the latest P6 slice or repair candidate');
  if (summary !== null) {
    check(manifest.current_slice === summary.currentSlice && manifest.next_slice === summary.nextSlice, 'current standing does not project the P6 matrix');
    check(migrationMax === summary.restoreSchemaVersion, 'active migrations do not match the P6 milestone');
    check(connectorVersion === summary.connectorVersion, 'connector contract does not match the P6 milestone');
    errors.push(
      ...validateClassification(
        {
          ...snapshot.restoreSchemaClassification,
          expectedSha256: execution.restoreSchemaClassificationSha256,
        },
        summary.restoreSchemaVersion,
      ),
    );
  }
  return errors;
}
