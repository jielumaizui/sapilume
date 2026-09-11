import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const COMMIT_PATTERN = /^[a-f0-9]{40}$/u;
export const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
export const COVERAGE_KEYS = ['cleanup', 'diagnostics', 'lifecycle', 'portable', 'ui', 'upgrade'];
export const REMOTE_WORKFLOW_IDS = [
  'p2-windows-shared-preflight',
  'p2-claude-code-windows',
  'p2-cline-windows',
  'p2-codex-windows',
  'p2-core-lifecycle-windows',
  'p2-hermes-windows',
  'p2-openclaw-windows',
  'p2-opencode-windows',
];

const REMOTE_RECEIPT_KEYS = [
  'artifactName',
  'artifactRef',
  'endedAtMs',
  'fullCommit',
  'jobId',
  'matrixArch',
  'nodeVersion',
  'pnpmVersion',
  'result',
  'retentionDays',
  'runId',
  'runnerArch',
  'runnerImage',
  'runnerOs',
  'runUrl',
  'schema',
  'startedAtMs',
  'workflowId',
];
const PHYSICAL_EVIDENCE_KEYS = [
  'arch',
  'cellId',
  'coverage',
  'credentialPrefix',
  'endedAtMs',
  'fullCommit',
  'machineId',
  'osBuild',
  'osVersion',
  'result',
  'roots',
  'schema',
  'startedAtMs',
  'taskSchedulerPath',
];
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export function addError(errors, condition, message) {
  if (!condition) errors.push(message);
}

export function exactKeys(value, expected) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...expected].sort().join(',');
}

export function utf8Length(value) {
  return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : -1;
}

export function boundedString(value, maximum, { ascii = false, minimum = 1 } = {}) {
  const bytes = utf8Length(value);
  return bytes >= minimum && bytes <= maximum && (!ascii || /^[\x20-\x7e]+$/u.test(value));
}

export function nonnegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

export function sortedUniqueStrings(values) {
  return Array.isArray(values) && values.every((value, index) => typeof value === 'string' && (index === 0 || compareUtf8(values[index - 1], value) < 0));
}

export function validEvidencePath(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\\') ||
    value.startsWith('/') ||
    value !== value.normalize('NFC') ||
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    return false;
  const segments = value.split('/');
  return (
    segments[0] === '04-P2执行证据' &&
    segments.length > 1 &&
    segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..' && utf8Length(segment) <= 255)
  );
}

function assertUnicodeScalars(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) throw new Error('contains an unpaired surrogate');
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error('contains an unpaired surrogate');
    }
  }
}

function canonicalScj1(value, ancestors = new Set(), depth = 0) {
  if (depth > 256) throw new Error('exceeds the nesting bound');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') {
    assertUnicodeScalars(value);
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!nonnegativeSafeInteger(value)) throw new Error('contains a nonnegative unsafe integer');
    return String(value);
  }
  if (typeof value !== 'object') throw new Error('contains an unsupported value');
  if (ancestors.has(value)) throw new Error('contains a cycle');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map((entry) => canonicalScj1(entry, ancestors, depth + 1)).join(',')}]`;
    return `{${Object.keys(value)
      .map((key) => {
        assertUnicodeScalars(key);
        return key;
      })
      .sort(compareUtf8)
      .map((key) => `${JSON.stringify(key)}:${canonicalScj1(value[key], ancestors, depth + 1)}`)
      .join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

export function parseScj1Evidence(bytes, maximumBytes, label, errors) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maximumBytes) {
    errors.push(`${label} is empty or exceeds ${maximumBytes} bytes`);
    return null;
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    errors.push(`${label} has a UTF-8 BOM`);
    return null;
  }
  try {
    const source = TEXT_DECODER.decode(bytes);
    const value = JSON.parse(source);
    if (canonicalScj1(value) !== source) throw new Error('is not canonical SCJ1');
    return value;
  } catch (error) {
    errors.push(`${label} is not strict SCJ1: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function loadScj1Evidence({ path, digest, maximumBytes, label, snapshot, errors }) {
  if (!validEvidencePath(path) || !DIGEST_PATTERN.test(digest ?? '')) {
    errors.push(`${label} path or digest is malformed`);
    return null;
  }
  let bytes;
  try {
    bytes = snapshot.closure.readEvidence(path, maximumBytes);
  } catch (error) {
    errors.push(`${label} cannot be reopened safely: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  if (!Buffer.isBuffer(bytes) || sha256(bytes) !== digest) {
    errors.push(`${label} digest does not match exact bytes`);
    return null;
  }
  const body = parseScj1Evidence(bytes, maximumBytes, label, errors);
  return body === null ? null : { body, bytes };
}

export function verifyEvidenceRef(ref, { containingPath, label, snapshot, errors }) {
  if (
    !exactKeys(ref, ['bytes', 'path', 'sha256']) ||
    !validEvidencePath(ref?.path) ||
    ref.path === containingPath ||
    !nonnegativeSafeInteger(ref?.bytes) ||
    ref.bytes > 64 * 1024 * 1024 ||
    !DIGEST_PATTERN.test(ref?.sha256 ?? '')
  ) {
    errors.push(`${label} is malformed or self-referential`);
    return null;
  }
  let bytes;
  try {
    bytes = snapshot.closure.readEvidence(ref.path, 64 * 1024 * 1024);
  } catch (error) {
    errors.push(`${label} cannot be reopened safely: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  if (!Buffer.isBuffer(bytes) || bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256) {
    errors.push(`${label} length or digest does not match exact bytes`);
    return null;
  }
  return bytes;
}

export function validateReferenceList(refs, context) {
  const { errors, label } = context;
  if (!Array.isArray(refs) || refs.length > 64 || !sortedUniqueStrings(refs.map((ref) => ref?.path))) {
    errors.push(`${label} must contain at most 64 path-sorted unique evidence refs`);
    return [];
  }
  return refs.map((ref, index) => ({ ref, bytes: verifyEvidenceRef(ref, { ...context, label: `${label}[${index}]` }) }));
}

function githubRunJobUrl(value, runId, jobId) {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.search === '' &&
      parsed.hash === '' &&
      parsed.pathname.endsWith(`/actions/runs/${runId}/job/${jobId}`)
    );
  } catch {
    return false;
  }
}

export function validateRemoteReceiptBody(receipt, { expected = {}, containingPath, snapshot, errors, label }) {
  addError(errors, exactKeys(receipt, REMOTE_RECEIPT_KEYS), `${label} has unknown or missing fields`);
  addError(errors, receipt?.schema === 'WINDOWS_REMOTE_CELL_RECEIPT_V1', `${label} schema drifted`);
  addError(errors, REMOTE_WORKFLOW_IDS.includes(receipt?.workflowId), `${label} workflow id is invalid`);
  addError(errors, receipt?.workflowId === (expected.workflowId ?? receipt?.workflowId), `${label} workflow projection drifted`);
  addError(errors, receipt?.matrixArch === 'x64' && receipt?.runnerArch === 'x64', `${label} architecture is not x64`);
  addError(errors, COMMIT_PATTERN.test(receipt?.fullCommit ?? ''), `${label} full commit is malformed`);
  addError(errors, /^[0-9]{1,32}$/u.test(receipt?.runId ?? '') && /^[0-9]{1,32}$/u.test(receipt?.jobId ?? ''), `${label} run or job id is malformed`);
  addError(errors, githubRunJobUrl(receipt?.runUrl, receipt?.runId, receipt?.jobId), `${label} run URL does not bind its run and job`);
  for (const field of ['runnerImage', 'runnerOs', 'artifactName']) addError(errors, boundedString(receipt?.[field], 256), `${label} ${field} is malformed`);
  addError(errors, /^24\.\d+\.\d+$/u.test(receipt?.nodeVersion ?? ''), `${label} Node version is malformed`);
  addError(errors, receipt?.nodeVersion === snapshot.closure.expectedNodeVersion, `${label} Node version drifted`);
  addError(errors, receipt?.pnpmVersion === snapshot.closure.expectedPnpmVersion, `${label} pnpm version drifted`);
  addError(errors, nonnegativeSafeInteger(receipt?.startedAtMs) && nonnegativeSafeInteger(receipt?.endedAtMs), `${label} timestamps are malformed`);
  addError(errors, receipt?.endedAtMs >= receipt?.startedAtMs, `${label} timestamps are reversed`);
  addError(errors, ['PASSED', 'FAILED'].includes(receipt?.result), `${label} result is invalid`);
  addError(errors, positiveSafeInteger(receipt?.retentionDays), `${label} retention is invalid`);
  const artifactBytes = verifyEvidenceRef(receipt?.artifactRef, {
    containingPath,
    label: `${label} artifactRef`,
    snapshot,
    errors,
  });
  return { artifactBytes, receipt };
}

function absoluteWindowsPath(value) {
  return boundedString(value, 32 * 1024) && /^(?:[A-Za-z]:\\|\\\\)/u.test(value);
}

export function validPhysicalRoots(roots) {
  return (
    exactKeys(roots, ['agentFixtureRoots', 'installationRoot', 'tempRoot']) &&
    absoluteWindowsPath(roots.installationRoot) &&
    absoluteWindowsPath(roots.tempRoot) &&
    sortedUniqueStrings(roots.agentFixtureRoots) &&
    roots.agentFixtureRoots.every(absoluteWindowsPath)
  );
}

function validRelativeResidualPath(value) {
  if (value === '.') return true;
  if (!boundedString(value, 32 * 1024) || value !== value.normalize('NFC') || /[\\:\u0000-\u001f\u007f]/u.test(value)) return false;
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..' && utf8Length(segment) <= 255);
}

function validateResidual(residual, roots, taskPath, credentialPrefix) {
  if (residual?.kind === 'PATH') {
    const token = residual.rootToken;
    const fixture = /^AGENT_FIXTURE:(\d+)$/u.exec(token ?? '');
    return (
      exactKeys(residual, ['entryType', 'kind', 'relativePath', 'rootToken']) &&
      (['INSTALLATION_ROOT', 'TEMP_ROOT'].includes(token) || (fixture !== null && Number(fixture[1]) < roots.agentFixtureRoots.length)) &&
      validRelativeResidualPath(residual.relativePath) &&
      ['REGULAR_FILE', 'DIRECTORY', 'REPARSE_POINT', 'OTHER'].includes(residual.entryType)
    );
  }
  if (residual?.kind === 'SCHEDULED_TASK') {
    return exactKeys(residual, ['kind', 'taskPath']) && (residual.taskPath === taskPath || residual.taskPath.startsWith(`${taskPath}\\`));
  }
  if (residual?.kind === 'CREDENTIAL') {
    return (
      exactKeys(residual, ['account', 'kind', 'service']) &&
      boundedString(residual.service, 512) &&
      boundedString(residual.account, 512) &&
      residual.account.startsWith(credentialPrefix)
    );
  }
  if (residual?.kind === 'PROCESS') {
    return (
      exactKeys(residual, ['executableIdentityDigest', 'kind', 'pid']) &&
      positiveSafeInteger(residual.pid) &&
      DIGEST_PATTERN.test(residual.executableIdentityDigest)
    );
  }
  if (residual?.kind === 'LISTENER') {
    return (
      exactKeys(residual, ['address', 'kind', 'pid', 'port', 'protocol']) &&
      residual.protocol === 'TCP' &&
      ['127.0.0.1', '::1'].includes(residual.address) &&
      positiveSafeInteger(residual.port) &&
      residual.port <= 65_535 &&
      positiveSafeInteger(residual.pid)
    );
  }
  return (
    residual?.kind === 'SCAN_FAILURE' &&
    exactKeys(residual, ['errorCode', 'kind', 'phase']) &&
    ['ENUMERATE_PATHS', 'TASKS', 'CREDENTIALS', 'PROCESSES', 'LISTENERS'].includes(residual.phase) &&
    boundedString(residual.errorCode, 128, { ascii: true })
  );
}

function compareResiduals(left, right) {
  const order = ['PATH', 'SCHEDULED_TASK', 'CREDENTIAL', 'PROCESS', 'LISTENER', 'SCAN_FAILURE'];
  const kind = order.indexOf(left.kind) - order.indexOf(right.kind);
  if (kind !== 0) return kind;
  const fields = {
    PATH: ['rootToken', 'relativePath', 'entryType'],
    SCHEDULED_TASK: ['taskPath'],
    CREDENTIAL: ['service', 'account'],
    PROCESS: ['pid', 'executableIdentityDigest'],
    LISTENER: ['protocol', 'address', 'port', 'pid'],
    SCAN_FAILURE: ['phase', 'errorCode'],
  }[left.kind];
  for (const field of fields ?? []) {
    const leftValue = left[field];
    const rightValue = right[field];
    const comparison =
      typeof leftValue === 'number' && typeof rightValue === 'number' ? leftValue - rightValue : compareUtf8(String(leftValue), String(rightValue));
    if (comparison !== 0) return comparison;
  }
  return 0;
}

function validateCoverage(coverage, { containingPath, snapshot, errors, label, roots, taskPath, credentialPrefix }) {
  addError(errors, exactKeys(coverage, COVERAGE_KEYS), `${label} coverage has unknown or missing branches`);
  for (const key of COVERAGE_KEYS) {
    const branch = coverage?.[key];
    const expectedKeys = key === 'cleanup' ? ['evidenceRefs', 'residuals', 'status'] : ['evidenceRefs', 'status'];
    addError(errors, exactKeys(branch, expectedKeys), `${label} ${key} coverage has unknown or missing fields`);
    addError(errors, ['PASSED', 'FAILED', 'NOT_RUN'].includes(branch?.status), `${label} ${key} coverage status is invalid`);
    const refs = validateReferenceList(branch?.evidenceRefs, {
      containingPath,
      label: `${label} ${key} evidenceRefs`,
      snapshot,
      errors,
    });
    addError(errors, branch?.status === 'NOT_RUN' ? refs.length === 0 : refs.length > 0, `${label} ${key} evidence refs do not match status`);
    if (key === 'cleanup') {
      addError(errors, Array.isArray(branch?.residuals) && branch.residuals.length <= 256, `${label} cleanup residuals are malformed`);
      const residuals = Array.isArray(branch?.residuals) ? branch.residuals : [];
      addError(
        errors,
        residuals.every((entry) => validateResidual(entry, roots, taskPath, credentialPrefix)) &&
          residuals.every((entry, index) => index === 0 || compareResiduals(residuals[index - 1], entry) < 0),
        `${label} cleanup residuals are invalid, unsorted or duplicated`,
      );
      addError(errors, branch?.status === 'FAILED' ? residuals.length > 0 : residuals.length === 0, `${label} cleanup residuals do not match status`);
    }
  }
}

export function validatePhysicalEvidenceBody(body, { expected = {}, containingPath, snapshot, errors, label }) {
  addError(errors, exactKeys(body, PHYSICAL_EVIDENCE_KEYS), `${label} has unknown or missing fields`);
  addError(errors, body?.schema === 'WINDOWS_PHYSICAL_CELL_EVIDENCE_V1', `${label} schema drifted`);
  addError(errors, ['windows_10_x64', 'windows_11_x64'].includes(body?.cellId), `${label} cell id is invalid`);
  addError(errors, body?.cellId === (expected.cellId ?? body?.cellId), `${label} cell projection drifted`);
  addError(errors, COMMIT_PATTERN.test(body?.fullCommit ?? ''), `${label} full commit is malformed`);
  addError(errors, boundedString(body?.machineId, 128), `${label} machine id is malformed`);
  addError(errors, body?.osVersion === (body?.cellId === 'windows_10_x64' ? 'WINDOWS_10' : 'WINDOWS_11'), `${label} OS version does not match cell`);
  addError(errors, boundedString(body?.osBuild, 64, { ascii: true }), `${label} OS build is malformed`);
  addError(errors, body?.arch === 'x64', `${label} architecture is not x64`);
  addError(errors, validPhysicalRoots(body?.roots), `${label} roots are not exact absolute Windows roots`);
  addError(errors, /^\\SapilumeValidation\\[^\\]+/u.test(body?.taskSchedulerPath ?? ''), `${label} task namespace is not isolated`);
  addError(errors, /^sapilume-validation-[A-Za-z0-9._-]+/u.test(body?.credentialPrefix ?? ''), `${label} credential prefix is not isolated`);
  addError(errors, nonnegativeSafeInteger(body?.startedAtMs) && nonnegativeSafeInteger(body?.endedAtMs), `${label} timestamps are malformed`);
  addError(errors, body?.endedAtMs >= body?.startedAtMs, `${label} timestamps are reversed`);
  addError(errors, ['PASSED', 'FAILED'].includes(body?.result), `${label} result is invalid`);
  validateCoverage(body?.coverage, {
    containingPath,
    snapshot,
    errors,
    label,
    roots: body?.roots ?? { agentFixtureRoots: [] },
    taskPath: body?.taskSchedulerPath ?? '',
    credentialPrefix: body?.credentialPrefix ?? '',
  });
  addError(
    errors,
    body?.result !== 'PASSED' || COVERAGE_KEYS.every((key) => body?.coverage?.[key]?.status === 'PASSED'),
    `${label} PASSED result requires all six coverage branches to pass`,
  );
  return body;
}

export function exactEqual(left, right) {
  return isDeepStrictEqual(left, right);
}
