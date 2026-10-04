// Root commands include preparation and whole suites. Keep their watchdogs
// separate from the 15-minute default for individual gate commands.
const LOCAL_AGGREGATE_COMMAND_DEADLINES_MS = Object.freeze({
  // Build, build contracts, development executable, Core, remaining packages.
  test: (15 + 15 + 15 + 35 + 15) * 60_000,
  // Build, Core coverage, remaining packages, critical-coverage checks.
  'test:coverage': (15 + 35 + 15 + 15) * 60_000,
  // Two builds, serial browser cases (127 currently total 89.5 minutes at
  // their unchanged deadlines), plus browser setup and teardown.
  'test:e2e': (15 + 15 + 90 + 15) * 60_000,
});

export function localAggregateCommandTimeoutMs(command) {
  return command.length === 1 && Object.hasOwn(LOCAL_AGGREGATE_COMMAND_DEADLINES_MS, command[0]) ? LOCAL_AGGREGATE_COMMAND_DEADLINES_MS[command[0]] : undefined;
}

function fail(message) {
  throw new Error(`P2_COMPLETE_GATE_PLAN_INVALID: ${message}`);
}

function validateEntry(entry, labels) {
  if (entry === null || typeof entry !== 'object') fail('plan entry must be an object');
  if (typeof entry.label !== 'string' || entry.label.length < 1 || entry.label.length > 256) fail('plan entry label is invalid');
  if (labels.has(entry.label)) fail(`duplicate plan entry label: ${entry.label}`);
  if (!Array.isArray(entry.command) || entry.command.length < 1 || entry.command.some((argument) => typeof argument !== 'string')) {
    fail(`plan entry command is invalid: ${entry.label}`);
  }
  labels.add(entry.label);
}

function detail(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function blocked(entry, blocker) {
  return Object.freeze({
    label: entry.label,
    command: Object.freeze([...entry.command]),
    status: 'BLOCKED',
    timedOut: false,
    directStatus: null,
    detail: blocker.detail,
  });
}

export function runCompleteGatePlan(plan, execute) {
  if (!Array.isArray(plan) || plan.length < 1) fail('plan must be a non-empty array');
  if (typeof execute !== 'function') fail('execute must be a function');
  const labels = new Set();
  for (const entry of plan.values()) validateEntry(entry, labels);

  const results = [];
  let blocker = null;
  for (const entry of plan) {
    if (blocker !== null) {
      results.push(blocked(entry, blocker));
      continue;
    }

    let outcome;
    try {
      outcome = execute(entry);
    } catch (error) {
      outcome = {
        passed: false,
        continuable: false,
        timedOut: false,
        status: null,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    if (outcome === null || typeof outcome !== 'object' || typeof outcome.passed !== 'boolean' || typeof outcome.continuable !== 'boolean') {
      outcome = {
        passed: false,
        continuable: false,
        timedOut: false,
        status: null,
        detail: `executor returned an invalid outcome: ${entry.label}`,
      };
    }
    const passed = outcome.passed === true;
    const result = Object.freeze({
      label: entry.label,
      command: Object.freeze([...entry.command]),
      status: passed ? 'PASS' : 'RED',
      timedOut: outcome.timedOut === true,
      directStatus: Number.isInteger(outcome.status) ? outcome.status : null,
      detail: detail(outcome.detail),
    });
    results.push(result);
    if (!passed && outcome.continuable === false) {
      blocker = Object.freeze({
        kind: 'EXECUTOR_UNSAFE_TO_CONTINUE',
        source: entry.label,
        detail: result.detail,
      });
    }
  }

  const counts = Object.freeze({
    total: results.length,
    pass: results.filter(({ status }) => status === 'PASS').length,
    red: results.filter(({ status }) => status === 'RED').length,
    blocked: results.filter(({ status }) => status === 'BLOCKED').length,
  });
  return Object.freeze({
    schema: 'P2_COMPLETE_GATE_PLAN_RECEIPT_V1',
    status: counts.red === 0 && counts.blocked === 0 ? 'PASS' : 'RED',
    counts,
    results: Object.freeze(results),
    blocker,
  });
}
