import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import type { RunningCore } from '../src/composition/root.js';
import { startCapabilityHttpFixture } from '../src/test-support/capability-http-fixture.js';
const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const p95 = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;

it('keeps accept/read/cancel bounded with 1000 problems, successful episodes and executions from real owners', async () => {
  const fixture = await startCapabilityHttpFixture(roots, cores);
  const commands = fixture.core.stack.capabilityCommands;
  const completed: { problemId: string; executionId: string }[] = [];
  for (let index = 0; index < 1000; index += 1) {
    const problem = commands.createProblem('WORKSHOP', { requestId: randomUUID(), question: `Explain synthetic count change ${index}.`, sourceRefs: [] });
    const task = commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: 'BASELINE' });
    await fixture.run();
    expect(commands.readStatus('WORKSHOP', task.executionId)?.state).toBe('SUCCEEDED');
    completed.push({ problemId: problem.problemId, executionId: task.executionId });
  }
  expect(fixture.core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_threads')).toEqual({ count: 1000 });
  expect(fixture.core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1000 });
  expect(fixture.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 1000 });
  const times = { accept: [] as number[], read: [] as number[], cancel: [] as number[] };
  for (let index = 0; index < 33; index += 1) {
    const previous = completed[index * 29]!;
    let at = performance.now();
    const task = commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: previous.problemId, inputRefs: [], method: 'AUTO' });
    const acceptedMs = performance.now() - at;
    at = performance.now();
    expect(commands.readStatus('WORKSHOP', previous.executionId)?.output).not.toBeNull();
    const readMs = performance.now() - at;
    at = performance.now();
    expect(commands.cancelTask('WORKSHOP', task.executionId, task.revision)?.state).toBe('CANCELLED');
    const cancelMs = performance.now() - at;
    if (index >= 3) {
      times.accept.push(acceptedMs);
      times.read.push(readMs);
      times.cancel.push(cancelMs);
    }
  }
  await fixture.run();
  expect(fixture.requests).toHaveLength(1000);
  const result = {
    corpus: { problems: 1000, episodes: 1000, executions: 1000 },
    warmups: 3,
    samples: 30,
    p95Ms: { accept: p95(times.accept), read: p95(times.read), cancel: p95(times.cancel) },
  };
  process.stdout.write(`${JSON.stringify({ schema: 'P6_01_SCOPED_PERFORMANCE_V1', ...result })}\n`);
  expect(result.p95Ms.accept).toBeLessThanOrEqual(300);
  expect(result.p95Ms.read).toBeLessThanOrEqual(200);
  expect(result.p95Ms.cancel).toBeLessThanOrEqual(500);
}, 240_000);
