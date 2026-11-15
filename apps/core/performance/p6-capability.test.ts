import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import type { RunningCore } from '../src/composition/root.js';
import { createCapabilityLoadCorpus } from './p6-capability-corpus.js';
const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const p95 = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;

it('keeps create/accept/read/cancel bounded with 1000 canonical problems, episodes and TASK executions plus the active first-domain method', async () => {
  const fixture = await createCapabilityLoadCorpus(roots, cores);
  const commands = fixture.core.stack.capabilityCommands;
  const completed = fixture.completed;
  const times = { create: [] as number[], accept: [] as number[], read: [] as number[], cancel: [] as number[], readLearned: [] as number[] };
  for (let index = 0; index < 33; index += 1) {
    const previous = completed[index * 29]!;
    let at = performance.now();
    const problem = commands.createProblem('WORKSHOP', {
      requestId: randomUUID(),
      question: `Measured problem ${index}`,
      sourceRefs: [],
      problemClass: 'CHANGE_EXPLANATION_V1',
    });
    const createdMs = performance.now() - at;
    at = performance.now();
    const task = commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: fixture.capabilityId });
    const acceptedMs = performance.now() - at;
    at = performance.now();
    expect(commands.readStatus('WORKSHOP', previous.executionId)?.output).not.toBeNull();
    const readMs = performance.now() - at;
    at = performance.now();
    expect(commands.cancelTask('WORKSHOP', task.executionId, task.revision)?.state).toBe('CANCELLED');
    const cancelMs = performance.now() - at;
    at = performance.now();
    const learned = commands.readStatus('WORKSHOP', fixture.generatedTask.executionId);
    const readLearnedMs = performance.now() - at;
    expect(learned?.analysisResult?.methodRef.kind).toBe('LEARNED');
    expect(learned?.analysisResult?.claims[0]?.kind).toBe('COMPUTED');
    expect(learned?.output).not.toBeNull();
    if (index >= 3) {
      times.create.push(createdMs);
      times.accept.push(acceptedMs);
      times.read.push(readMs);
      times.cancel.push(cancelMs);
      times.readLearned.push(readLearnedMs);
    }
  }
  expect(fixture.core.stack.db.get("SELECT COUNT(*) AS count FROM ac_executions WHERE purpose='TASK' AND state='CANCELLED'")).toEqual({ count: 33 });
  const result = {
    corpus: { problems: 1000, episodes: 1000, executions: 1000 },
    warmups: 3,
    samples: 30,
    activeCapabilities: 1,
    simulatedQuotaDays: fixture.simulatedQuotaDays,
    p95Ms: { create: p95(times.create), accept: p95(times.accept), read: p95(times.read), cancel: p95(times.cancel), readLearned: p95(times.readLearned) },
  };
  process.stdout.write(`${JSON.stringify({ schema: 'P6_CAPABILITY_PERFORMANCE_V1', ...result })}\n`);
  expect(result.p95Ms.create).toBeLessThanOrEqual(300);
  expect(result.p95Ms.accept).toBeLessThanOrEqual(300);
  expect(result.p95Ms.read).toBeLessThanOrEqual(200);
  expect(result.p95Ms.cancel).toBeLessThanOrEqual(500);
  expect(result.p95Ms.readLearned).toBeLessThanOrEqual(200);
}, 240_000);
