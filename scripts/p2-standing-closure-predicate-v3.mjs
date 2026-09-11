import {
  addError,
  boundedString,
  COMMIT_PATTERN,
  COVERAGE_KEYS,
  exactEqual,
  exactKeys,
  loadScj1Evidence,
  parseScj1Evidence,
  REMOTE_WORKFLOW_IDS,
  sortedUniqueStrings,
  validatePhysicalEvidenceBody,
  validateReferenceList,
  validateRemoteReceiptBody,
} from './p2-standing-evidence-v3.mjs';

const REMOTE_CELL_KEYS = ['artifactHash', 'fullCommit', 'jobId', 'receiptDigest', 'receiptPath', 'runId', 'runUrl', 'runnerImage', 'status'];
const PHYSICAL_CELL_KEYS = ['coverage', 'evidenceDigest', 'evidencePath', 'fullCommit', 'status'];
const PHYSICAL_CELL_IDS = ['windows_10_x64', 'windows_11_x64'];
const FINDING_STATUSES = ['NEW', 'CONFIRMED', 'LOCAL_FIX_COMMITTED', 'GITHUB_REPUBLISHED', 'RETEST_FAILED', 'VERIFIED_FIXED', 'NOT_REPRODUCIBLE_WITH_EVIDENCE'];
const OPEN_FINDING_STATUSES = FINDING_STATUSES.slice(0, 5);
const TERMINAL_FINDING_STATUSES = FINDING_STATUSES.slice(5);
const FINDING_KEYS = [
  'actual',
  'environment',
  'evidenceRefs',
  'expected',
  'findingId',
  'observedCommit',
  'retestCommit',
  'severity',
  'status',
  'steps',
  'suspectedOwner',
];
const ALLOWED_CLOSURE_PATHS = new Set(['README.md', 'AGENTS.md', 'docs/p2-execution-record.md']);

function remoteManifestCells(reliability) {
  const remote = reliability?.windows_remote_evidence;
  return [
    { workflowId: 'p2-windows-shared-preflight', cell: remote?.shared_preflight?.x64, shared: true },
    ...REMOTE_WORKFLOW_IDS.slice(1).map((workflowId) => ({ workflowId, cell: remote?.full_x64_suites?.[workflowId]?.x64, shared: false })),
  ];
}

function validateRemoteCells(snapshot, errors) {
  const reliability = snapshot.manifest.status.p2_06_reliability;
  const remote = reliability.windows_remote_evidence;
  addError(
    errors,
    exactKeys(remote, ['full_x64_suites', 'orchestratorWorkflowId', 'shared_preflight']),
    'P2-06I remote evidence topology has unknown or missing fields',
  );
  addError(errors, remote?.orchestratorWorkflowId === 'p2-windows-validation', 'P2-06I remote orchestrator workflow id drifted');
  addError(errors, exactKeys(remote?.shared_preflight, ['workflowId', 'x64']), 'P2-06I shared preflight topology is malformed');
  addError(errors, remote?.shared_preflight?.workflowId === 'p2-windows-shared-preflight', 'P2-06I shared preflight workflow id drifted');
  addError(errors, exactKeys(remote?.full_x64_suites, REMOTE_WORKFLOW_IDS.slice(1)), 'P2-06I full-suite denominator is not exactly seven x64 workflows');
  for (const workflowId of REMOTE_WORKFLOW_IDS.slice(1)) {
    addError(errors, exactKeys(remote?.full_x64_suites?.[workflowId], ['x64']), `${workflowId} does not contain exactly one x64 cell`);
  }
  const testedCommit = reliability.testedProductCommit;
  const records = [];
  for (const { workflowId, cell, shared } of remoteManifestCells(snapshot.manifest.status.p2_06_reliability)) {
    const label = `P2-06I remote ${workflowId}`;
    addError(errors, exactKeys(cell, REMOTE_CELL_KEYS), `${label} manifest cell has unknown or missing fields`);
    addError(errors, cell?.status === 'PASSED', `${label} is not PASSED`);
    const loaded = loadScj1Evidence({
      path: cell?.receiptPath,
      digest: cell?.receiptDigest,
      maximumBytes: 64 * 1024,
      label: `${label} receipt`,
      snapshot,
      errors,
    });
    if (loaded === null) continue;
    const before = errors.length;
    const { receipt } = validateRemoteReceiptBody(loaded.body, {
      expected: { workflowId },
      containingPath: cell.receiptPath,
      snapshot,
      errors,
      label: `${label} receipt`,
    });
    addError(errors, receipt.fullCommit === testedCommit, `${label} does not bind testedProductCommit`);
    addError(errors, receipt.result === cell.status, `${label} result projection drifted`);
    for (const field of ['fullCommit', 'runId', 'runUrl', 'jobId', 'runnerImage']) {
      addError(errors, receipt[field] === cell[field], `${label} ${field} projection drifted`);
    }
    addError(errors, receipt.artifactRef?.sha256 === cell.artifactHash, `${label} artifact hash projection drifted`);
    if (errors.length === before) records.push({ ...receipt, receiptPath: cell.receiptPath, shared });
  }
  addError(errors, records.length === 8, 'P2-06I remote evidence does not contain eight valid PASSED receipts');
  if (records.length === 8) {
    const runIds = new Set(records.map((record) => record.runId));
    addError(errors, runIds.size === 1, 'P2-06I remote receipts are mixed across orchestrator runs');
    const shared = records.find((record) => record.shared);
    for (const record of records.filter((candidate) => !candidate.shared)) {
      addError(errors, shared.endedAtMs <= record.startedAtMs, `${record.workflowId} started before shared preflight completed`);
    }
  }
  return records;
}

function unavailablePhysicalCell(cell, label, errors) {
  addError(errors, exactKeys(cell, PHYSICAL_CELL_KEYS), `${label} manifest cell has unknown or missing fields`);
  addError(errors, cell?.status === 'UNAVAILABLE', `${label} is neither PASSED nor UNAVAILABLE`);
  addError(
    errors,
    cell?.fullCommit === null && cell?.evidencePath === null && cell?.evidenceDigest === null,
    `${label} UNAVAILABLE cell contains fabricated evidence`,
  );
  addError(errors, exactKeys(cell?.coverage, COVERAGE_KEYS), `${label} manifest coverage is malformed`);
  addError(
    errors,
    COVERAGE_KEYS.every((key) => cell?.coverage?.[key] === 'NOT_RUN'),
    `${label} UNAVAILABLE coverage is not all NOT_RUN`,
  );
}

function validatePhysicalCells(snapshot, errors) {
  const reliability = snapshot.manifest.status.p2_06_reliability;
  const physical = reliability.windows_physical_evidence;
  addError(errors, exactKeys(physical, PHYSICAL_CELL_IDS), 'P2-06I physical denominator is not exactly Windows 10 and Windows 11 x64');
  const records = [];
  for (const cellId of PHYSICAL_CELL_IDS) {
    const cell = physical?.[cellId];
    const label = `P2-06I physical ${cellId}`;
    if (cell?.status === 'UNAVAILABLE') {
      unavailablePhysicalCell(cell, label, errors);
      continue;
    }
    addError(errors, exactKeys(cell, PHYSICAL_CELL_KEYS), `${label} manifest cell has unknown or missing fields`);
    addError(errors, cell?.status === 'PASSED', `${label} is neither PASSED nor UNAVAILABLE`);
    const loaded = loadScj1Evidence({
      path: cell?.evidencePath,
      digest: cell?.evidenceDigest,
      maximumBytes: 1024 * 1024,
      label: `${label} evidence`,
      snapshot,
      errors,
    });
    if (loaded === null) continue;
    const before = errors.length;
    const body = validatePhysicalEvidenceBody(loaded.body, {
      expected: { cellId },
      containingPath: cell.evidencePath,
      snapshot,
      errors,
      label: `${label} evidence`,
    });
    addError(errors, body.fullCommit === reliability.testedProductCommit, `${label} does not bind testedProductCommit`);
    addError(errors, body.result === cell.status, `${label} result projection drifted`);
    addError(errors, body.fullCommit === cell.fullCommit, `${label} fullCommit projection drifted`);
    addError(
      errors,
      exactKeys(cell.coverage, COVERAGE_KEYS) && COVERAGE_KEYS.every((key) => body.coverage?.[key]?.status === cell.coverage[key]),
      `${label} coverage projection drifted`,
    );
    addError(
      errors,
      COVERAGE_KEYS.every((key) => body.coverage?.[key]?.status === 'PASSED'),
      `${label} does not have six PASSED coverage branches`,
    );
    if (errors.length === before) records.push({ ...body, evidencePath: cell.evidencePath });
  }
  addError(errors, records.length >= 1, 'P2-06I requires at least one valid PASSED physical x64 cell');
  return records;
}

function matchingRemoteEnvironment(environment, receipt, observed) {
  return (
    exactKeys(environment, ['jobId', 'kind', 'matrixArch', 'runId', 'runnerImage', 'runnerOs', 'workflowId']) &&
    environment.kind === 'REMOTE_CI' &&
    ['workflowId', 'matrixArch', 'runnerImage', 'runnerOs'].every((key) => environment[key] === receipt[key]) &&
    (!observed || ['runId', 'jobId'].every((key) => environment[key] === receipt[key]))
  );
}

function matchingPhysicalEnvironment(environment, evidence, observed) {
  return (
    exactKeys(environment, ['arch', 'cellId', 'kind', 'machineId', 'osBuild', 'osVersion', 'roots']) &&
    environment.kind === 'PHYSICAL' &&
    ['cellId', 'machineId', 'osVersion', 'osBuild', 'arch'].every((key) => environment[key] === evidence[key]) &&
    (!observed || exactEqual(environment.roots, evidence.roots))
  );
}

function validateFindingSource(bytes, refPath, entry, snapshot, errors, label) {
  const parseErrors = [];
  const body = parseScj1Evidence(bytes, 1024 * 1024, label, parseErrors);
  if (body === null) return null;
  if (!['WINDOWS_REMOTE_CELL_RECEIPT_V1', 'WINDOWS_PHYSICAL_CELL_EVIDENCE_V1'].includes(body.schema)) return null;
  if (body.schema === 'WINDOWS_REMOTE_CELL_RECEIPT_V1' && bytes.length > 64 * 1024) {
    errors.push(`${label} remote receipt exceeds 65536 bytes`);
    return null;
  }
  const before = errors.length;
  if (body.schema === 'WINDOWS_REMOTE_CELL_RECEIPT_V1') {
    validateRemoteReceiptBody(body, { containingPath: refPath, snapshot, errors, label });
    if (errors.length !== before) return null;
    return {
      commit: body.fullCommit,
      result: body.result,
      observedEnvironment: matchingRemoteEnvironment(entry.environment, body, true),
      retestEnvironment: matchingRemoteEnvironment(entry.environment, body, false),
    };
  }
  if (body.schema === 'WINDOWS_PHYSICAL_CELL_EVIDENCE_V1') {
    validatePhysicalEvidenceBody(body, { containingPath: refPath, snapshot, errors, label });
    if (errors.length !== before) return null;
    return {
      commit: body.fullCommit,
      result: body.result,
      observedEnvironment: matchingPhysicalEnvironment(entry.environment, body, true),
      retestEnvironment: matchingPhysicalEnvironment(entry.environment, body, false),
    };
  }
  return null;
}

function firstParentAncestor(snapshot, ancestor, descendant, strict, label, errors) {
  try {
    const result = snapshot.closure.isFirstParentAncestor(ancestor, descendant, strict);
    addError(errors, result === true, label);
    return result === true;
  } catch (error) {
    errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function validateFinding(entry, indexPath, testedCommit, snapshot, errors, position) {
  const label = `P2-06I finding ${entry?.findingId ?? position}`;
  addError(errors, exactKeys(entry, FINDING_KEYS), `${label} has unknown or missing fields`);
  addError(errors, /^WIN-P2-06I-[0-9]{3,}$/u.test(entry?.findingId ?? ''), `${label} id is malformed`);
  addError(errors, COMMIT_PATTERN.test(entry?.observedCommit ?? ''), `${label} observed commit is malformed`);
  addError(errors, Array.isArray(entry?.steps) && entry.steps.length >= 1 && entry.steps.length <= 256, `${label} steps are malformed`);
  addError(
    errors,
    entry?.steps?.every((step) => boundedString(step, 4096)),
    `${label} contains a malformed step`,
  );
  for (const field of ['expected', 'actual', 'suspectedOwner']) addError(errors, boundedString(entry?.[field], 16 * 1024), `${label} ${field} is malformed`);
  addError(errors, ['BLOCKER', 'MAJOR', 'MINOR'].includes(entry?.severity), `${label} severity is invalid`);
  addError(errors, FINDING_STATUSES.includes(entry?.status), `${label} status is invalid`);
  addError(
    errors,
    entry?.observedCommit === testedCommit ||
      firstParentAncestor(snapshot, entry?.observedCommit, testedCommit, false, `${label} observed commit is not a first-parent ancestor`, errors),
    `${label} provenance is invalid`,
  );
  const refs = validateReferenceList(entry?.evidenceRefs, {
    containingPath: indexPath,
    label: `${label} evidenceRefs`,
    snapshot,
    errors,
  });
  addError(errors, refs.length > 0, `${label} has no evidence refs`);
  const sources = refs
    .filter(({ bytes }) => bytes !== null)
    .map(({ ref, bytes }, index) => validateFindingSource(bytes, ref.path, entry, snapshot, errors, `${label} source[${index}]`))
    .filter(Boolean);
  addError(
    errors,
    sources.some((source) => source.observedEnvironment && source.commit === entry?.observedCommit),
    `${label} has no matching observed-commit source`,
  );
  if (TERMINAL_FINDING_STATUSES.includes(entry?.status)) {
    addError(errors, entry?.retestCommit === testedCommit, `${label} terminal retest commit does not equal testedProductCommit`);
    if (entry?.status === 'VERIFIED_FIXED') {
      firstParentAncestor(snapshot, entry.observedCommit, testedCommit, true, `${label} fix is not a strict first-parent descendant`, errors);
    }
    addError(
      errors,
      sources.some((source) => source.retestEnvironment && source.commit === testedCommit && source.result === 'PASSED'),
      `${label} has no matching PASSED retest source`,
    );
  } else if (entry?.status === 'RETEST_FAILED') {
    addError(errors, COMMIT_PATTERN.test(entry?.retestCommit ?? ''), `${label} failed retest commit is malformed`);
    addError(
      errors,
      sources.some((source) => source.retestEnvironment && source.commit === entry?.retestCommit && source.result === 'FAILED'),
      `${label} has no matching FAILED retest source`,
    );
  } else {
    addError(errors, entry?.retestCommit === null, `${label} non-retest status must have a null retest commit`);
  }
}

function validateFindings(snapshot, errors) {
  const reliability = snapshot.manifest.status.p2_06_reliability;
  const findings = reliability.windows_findings;
  addError(errors, exactKeys(findings, ['indexDigest', 'indexPath', 'statusCounts']), 'P2-06I findings manifest projection is malformed');
  const loaded = loadScj1Evidence({
    path: findings?.indexPath,
    digest: findings?.indexDigest,
    maximumBytes: 1024 * 1024,
    label: 'P2-06I findings index',
    snapshot,
    errors,
  });
  if (loaded === null) return;
  const index = loaded.body;
  addError(errors, exactKeys(index, ['entries', 'schema', 'testedProductCommit']), 'P2-06I findings index has unknown or missing fields');
  addError(errors, index.schema === 'WINDOWS_FINDINGS_INDEX_V1', 'P2-06I findings index schema drifted');
  addError(errors, index.testedProductCommit === reliability.testedProductCommit, 'P2-06I findings index does not bind testedProductCommit');
  addError(errors, Array.isArray(index.entries), 'P2-06I findings entries are malformed');
  const entries = Array.isArray(index.entries) ? index.entries : [];
  addError(errors, sortedUniqueStrings(entries.map((entry) => entry?.findingId)), 'P2-06I findings are not sorted and unique');
  entries.forEach((entry, position) => {
    validateFinding(entry, findings.indexPath, reliability.testedProductCommit, snapshot, errors, position);
  });
  const counts = Object.fromEntries(FINDING_STATUSES.map((status) => [status, entries.filter((entry) => entry?.status === status).length]));
  addError(
    errors,
    exactKeys(findings?.statusCounts, FINDING_STATUSES) && exactEqual(findings.statusCounts, counts),
    'P2-06I findings status counts drifted from the index',
  );
  addError(
    errors,
    OPEN_FINDING_STATUSES.every((status) => counts[status] === 0),
    'P2-06I findings still contain an open status',
  );
}

export function validateP206IReleaseBoundary(reliability) {
  const errors = [];
  const policy = reliability?.windows_support_policy;
  addError(
    errors,
    exactKeys(policy, ['arm64', 'arm64AgentSuiteCertification', 'arm64PhysicalEvidence', 'productCiSync', 'x64']),
    'P2-06I Windows support policy has unknown or missing fields',
  );
  addError(errors, policy?.x64 === 'FORMAL_SUPPORT' && policy?.arm64 === 'NOT_SUPPORTED', 'P2-06I Windows support boundary drifted');
  addError(errors, policy?.arm64AgentSuiteCertification === 'NOT_APPLICABLE', 'P2-06I ARM64 Agent certification exclusion drifted');
  addError(errors, policy?.arm64PhysicalEvidence === 'NOT_APPLICABLE', 'P2-06I ARM64 physical evidence exclusion drifted');
  addError(errors, ['PENDING', 'LOCAL_VERIFIED'].includes(policy?.productCiSync), 'P2-06I product CI sync status is invalid');
  const release = reliability?.release_boundary;
  const expected = {
    production_trust_signing: 'PENDING',
    real_user_content: 'PENDING',
    user_visual_signoff: 'PENDING',
    current_user_cutover: 'NOT_STARTED',
    release: 'NOT_STARTED',
    release_publication: 'NOT_STARTED',
  };
  addError(errors, exactKeys(release, Object.keys(expected)) && exactEqual(release, expected), 'P2-06I release boundary overreaches validation scope');
  return errors;
}

function validateClosureCommits(snapshot, testedCommit, closureCommit, errors) {
  addError(errors, closureCommit === snapshot.productHead, 'P2-06I closureProductCommit does not equal current product HEAD');
  if (!COMMIT_PATTERN.test(closureCommit ?? '') || !COMMIT_PATTERN.test(testedCommit ?? '')) return;
  firstParentAncestor(snapshot, testedCommit, closureCommit, true, 'P2-06I tested commit is not a strict first-parent ancestor of closure commit', errors);
  let commits;
  try {
    commits = snapshot.closure.productCommitsSinceTested(testedCommit, closureCommit);
  } catch (error) {
    errors.push(`P2-06I closure commit range cannot be inspected: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  addError(errors, Array.isArray(commits) && commits.length > 0, 'P2-06I closure commit range is empty or malformed');
  if (!Array.isArray(commits)) return;
  addError(errors, commits.at(-1)?.commit === closureCommit, 'P2-06I closure commit range does not end at closureProductCommit');
  for (const commit of commits) {
    addError(
      errors,
      COMMIT_PATTERN.test(commit?.commit ?? '') && commit?.parentCount === 1,
      `P2-06I closure range contains a merge or malformed commit: ${commit?.commit}`,
    );
    addError(
      errors,
      Array.isArray(commit?.paths) && commit.paths.length > 0 && commit.paths.every((path) => ALLOWED_CLOSURE_PATHS.has(path)),
      `P2-06I closure commit changes a non-document path: ${commit?.commit}`,
    );
  }
}

export function validateP206IClosurePredicateV3(snapshot) {
  const errors = [];
  const reliability = snapshot?.manifest?.status?.p2_06_reliability;
  if (snapshot?.closure === undefined) return ['P2_06I_CLOSURE_PREDICATE_V3 runtime inputs are missing'];
  const slices = reliability?.local_slice_status;
  addError(
    errors,
    slices?.A === 'CLOSED' && slices?.B === 'LOCAL_VERIFIED' && ['C', 'E', 'D', 'F', 'G', 'H', 'I'].every((slice) => slices?.[slice] === 'LOCAL_VERIFIED'),
    'P2-06I local reliability slices are not all verified',
  );
  const testedCommit = reliability?.testedProductCommit;
  const closureCommit = reliability?.closureProductCommit;
  addError(errors, COMMIT_PATTERN.test(testedCommit ?? ''), 'P2-06I testedProductCommit is missing or malformed');
  addError(errors, COMMIT_PATTERN.test(closureCommit ?? ''), 'P2-06I closureProductCommit is missing or malformed');
  errors.push(...validateP206IReleaseBoundary(reliability));
  validateRemoteCells(snapshot, errors);
  validatePhysicalCells(snapshot, errors);
  validateFindings(snapshot, errors);
  addError(errors, snapshot.closure.productExecutionRecord?.includes(testedCommit), 'P2-06I product execution record does not bind testedProductCommit');
  addError(errors, snapshot.closure.productWorktreeClean === true, 'P2-06I product worktree is dirty');
  addError(errors, snapshot.closure.blueprintWorktreeClean === true, 'P2-06I blueprint worktree is dirty');
  validateClosureCommits(snapshot, testedCommit, closureCommit, errors);
  return errors;
}
