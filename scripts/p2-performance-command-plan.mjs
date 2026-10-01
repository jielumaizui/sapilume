const MINUTE = 60_000;
const DEFAULT_COMMAND_DEADLINE_MS = 15 * MINUTE;
const WINDOWS_JOB_SETTLEMENT_MS = 40_000;
const COMMAND_ORCHESTRATION_MS = 60_000;

function safeSum(values, label) {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`P2_PERFORMANCE_PLAN_INVALID: ${label} contains an invalid deadline`);
    total += value;
    if (!Number.isSafeInteger(total)) throw new Error(`P2_PERFORMANCE_PLAN_INVALID: ${label} deadline overflow`);
  }
  return total;
}

function rawCommandDeadline(...workloadDeadlines) {
  return safeSum(
    workloadDeadlines.map((deadline) => deadline + COMMAND_ORCHESTRATION_MS),
    'raw command',
  );
}

function ownedSequenceDeadline(...workloadDeadlines) {
  return safeSum([...workloadDeadlines.map((deadline) => deadline + WINDOWS_JOB_SETTLEMENT_MS), COMMAND_ORCHESTRATION_MS], 'owned sequence');
}

export const P2_PLATFORM_PERFORMANCE_GATE_PLAN = Object.freeze([
  Object.freeze({ gateFile: 'p2-portable-gate.mjs', deadlineMilliseconds: ownedSequenceDeadline(...Array(4).fill(DEFAULT_COMMAND_DEADLINE_MS)) }),
  Object.freeze({ gateFile: 'p2-lifecycle-gate.mjs', deadlineMilliseconds: ownedSequenceDeadline(...Array(3).fill(DEFAULT_COMMAND_DEADLINE_MS)) }),
  Object.freeze({ gateFile: 'p2-restore-gate.mjs', deadlineMilliseconds: ownedSequenceDeadline(...Array(3).fill(DEFAULT_COMMAND_DEADLINE_MS)) }),
  Object.freeze({ gateFile: 'p2-package-gate.mjs', deadlineMilliseconds: ownedSequenceDeadline(...Array(4).fill(DEFAULT_COMMAND_DEADLINE_MS)) }),
  Object.freeze({ gateFile: 'p2-diagnostics-gate.mjs', deadlineMilliseconds: ownedSequenceDeadline(...Array(4).fill(DEFAULT_COMMAND_DEADLINE_MS)) }),
]);

const platformPerformanceDeadline = ownedSequenceDeadline(
  DEFAULT_COMMAND_DEADLINE_MS,
  ...P2_PLATFORM_PERFORMANCE_GATE_PLAN.map(({ deadlineMilliseconds }) => deadlineMilliseconds),
);

export const P2_WINDOWS_PERFORMANCE_LEAF_PLAN = Object.freeze([
  Object.freeze({ script: 'test:performance:p1-global:backup-large', deadlineMilliseconds: rawCommandDeadline(30 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p1-global:source', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 30 * MINUTE, 20 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p1-global:context', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p1-global:projection', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 2 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p1-global:hive', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 10 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p1-global:web', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p2-consolidation', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p2-hybrid', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p2-quality', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p2-evidence-answer', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p2-agents', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p3-run', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p4-evolution', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p5-judgment-evidence', deadlineMilliseconds: rawCommandDeadline(...Array(5).fill(15 * MINUTE)) }),
  Object.freeze({ script: 'test:performance:p6-problem-action', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE, 15 * MINUTE) }),
  Object.freeze({ script: 'test:performance:p2-platform-reliability', deadlineMilliseconds: platformPerformanceDeadline }),
]);

export function deriveSerialPlanDeadline(plan) {
  return safeSum(
    plan.map(({ deadlineMilliseconds }) => deadlineMilliseconds),
    'serial plan',
  );
}

function performanceChildren(scripts, script) {
  const command = scripts[script];
  if (typeof command !== 'string') throw new Error(`P2_PERFORMANCE_PLAN_INVALID: package script ${script} is missing`);
  return [...command.matchAll(/(?:^| && )pnpm (test:performance:[a-z0-9:-]+)(?= && |$)/gu)].map((match) => match[1]);
}

function performanceLeaves(scripts, script, ancestors = new Set()) {
  if (ancestors.has(script)) throw new Error(`P2_PERFORMANCE_PLAN_INVALID: package script cycle at ${script}`);
  const children = performanceChildren(scripts, script);
  if (children.length === 0) return [script];
  const nextAncestors = new Set(ancestors).add(script);
  return children.flatMap((child) => performanceLeaves(scripts, child, nextAncestors));
}

export function assertP2WindowsPerformancePlan(
  scripts,
  fail,
  { leafPlan = P2_WINDOWS_PERFORMANCE_LEAF_PLAN, platformPlan = P2_PLATFORM_PERFORMANCE_GATE_PLAN } = {},
) {
  let packageLeaves;
  try {
    packageLeaves = performanceLeaves(scripts, 'test:performance');
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return;
  }
  const plannedLeaves = leafPlan.map(({ script }) => script);
  if (JSON.stringify(packageLeaves) !== JSON.stringify(plannedLeaves)) fail('Windows performance plan differs from the package-script DAG');
  const requiredPlatformSteps = new Map([
    ['p2-portable-gate.mjs', 4],
    ['p2-lifecycle-gate.mjs', 3],
    ['p2-restore-gate.mjs', 3],
    ['p2-package-gate.mjs', 4],
    ['p2-diagnostics-gate.mjs', 4],
  ]);
  if (platformPlan.length !== requiredPlatformSteps.size) fail('platform performance gate plan has the wrong denominator');
  for (const [index, [gateFile, steps]] of [...requiredPlatformSteps].entries()) {
    const gate = platformPlan[index];
    if (gate?.gateFile !== gateFile || gate.deadlineMilliseconds < ownedSequenceDeadline(...Array(steps).fill(DEFAULT_COMMAND_DEADLINE_MS))) {
      fail(`platform performance gate deadline is shorter than its serial subtree: ${gateFile}`);
    }
  }
  const minimums = new Map([
    ['test:performance:p1-global:backup-large', 30 * MINUTE],
    ['test:performance:p1-global:source', 65 * MINUTE],
    ['test:performance:p1-global:hive', 25 * MINUTE],
    ['test:performance:p1-global:web', 45 * MINUTE],
    ['test:performance:p5-judgment-evidence', 80 * MINUTE],
    ['test:performance:p2-platform-reliability', platformPerformanceDeadline],
  ]);
  for (const leaf of leafPlan) {
    if (leaf.deadlineMilliseconds < (minimums.get(leaf.script) ?? DEFAULT_COMMAND_DEADLINE_MS)) {
      fail(`Windows performance leaf deadline is shorter than its legal workload: ${leaf.script}`);
    }
  }
}

function receipt(status, plan, startedAt, now, completed, current, results, failures, blocker) {
  return Object.freeze({
    schema: 'P2_WINDOWS_PERFORMANCE_PLAN_RECEIPT_V2',
    status,
    aggregateDeadlineMilliseconds: deriveSerialPlanDeadline(plan),
    elapsedMilliseconds: Math.max(0, now() - startedAt),
    completed: Object.freeze([...completed]),
    current,
    results: Object.freeze([...results]),
    notExecuted: Object.freeze(results.filter(({ status: resultStatus }) => resultStatus === 'BLOCKED').map(({ script }) => script)),
    failure: failures[0] ?? blocker,
    failures: Object.freeze([...failures]),
    blocker,
  });
}

export function runSerialGatePlan(plan, execute, now = Date.now) {
  const aggregateDeadline = deriveSerialPlanDeadline(plan);
  const startedAt = now();
  const completed = [];
  const results = [];
  const failures = [];
  let blocker = null;
  for (const leaf of plan) {
    if (blocker !== null) {
      results.push(
        Object.freeze({
          script: leaf.script,
          status: 'BLOCKED',
          timedOut: false,
          directStatus: null,
          detail: blocker.detail,
        }),
      );
      continue;
    }
    const elapsed = now() - startedAt;
    if (!Number.isSafeInteger(elapsed) || elapsed < 0) throw new Error('P2_PERFORMANCE_PLAN_INVALID: clock must be monotonic integer milliseconds');
    const remaining = aggregateDeadline - elapsed;
    if (remaining < 1) {
      blocker = Object.freeze({
        kind: 'AGGREGATE_DEADLINE_EXCEEDED',
        source: leaf.script,
        timedOut: true,
        status: null,
        detail: null,
      });
      results.push(Object.freeze({ script: leaf.script, status: 'BLOCKED', timedOut: false, directStatus: null, detail: blocker.detail }));
      continue;
    }
    const allowed = Math.min(leaf.deadlineMilliseconds, remaining);
    let outcome;
    try {
      outcome = execute(leaf, allowed);
    } catch (error) {
      outcome = {
        passed: false,
        continuable: false,
        timedOut: false,
        status: null,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    const elapsedAfter = now() - startedAt;
    if (!Number.isSafeInteger(elapsedAfter) || elapsedAfter < elapsed) {
      throw new Error('P2_PERFORMANCE_PLAN_INVALID: clock must be monotonic integer milliseconds');
    }
    const passed = outcome.passed === true && elapsedAfter <= aggregateDeadline;
    const result = Object.freeze({
      script: leaf.script,
      status: passed ? 'PASS' : 'RED',
      timedOut: outcome.timedOut === true || elapsedAfter > aggregateDeadline,
      directStatus: Number.isInteger(outcome.status) ? outcome.status : null,
      detail: typeof outcome.detail === 'string' ? outcome.detail : null,
    });
    results.push(result);
    if (!passed) {
      const failure = Object.freeze({
        kind: elapsedAfter > aggregateDeadline ? 'AGGREGATE_DEADLINE_EXCEEDED' : 'LEAF_FAILED',
        source: leaf.script,
        timedOut: result.timedOut,
        status: result.directStatus,
        detail: result.detail,
      });
      failures.push(failure);
      if (elapsedAfter > aggregateDeadline || outcome.continuable === false) blocker = failure;
    } else {
      completed.push(leaf.script);
    }
  }
  return receipt(
    failures.length === 0 && blocker === null ? 'PASS' : 'RED',
    plan,
    startedAt,
    now,
    completed,
    blocker?.source ?? null,
    results,
    failures,
    blocker,
  );
}
