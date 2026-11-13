// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiCommandOutcomeUnknown } from '../../api/transport';
import { ProblemAnalysisPanel } from './ProblemAnalysisPanel';

vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));
const client = vi.hoisted(() => ({
  learn: vi.fn(),
  library: vi.fn(),
  problems: vi.fn(),
  problem: vi.fn(),
  status: vi.fn(),
  create: vi.fn(),
  analyze: vi.fn(),
  cancel: vi.fn(),
  continue: vi.fn(),
  outcome: vi.fn(),
  inspect: vi.fn(),
}));
vi.mock('../../api/capability-client', () => ({ capabilityClient: client }));
vi.mock('../../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: client.inspect }) }));
vi.mock('./ProblemSourcePicker', () => ({ ProblemSourcePicker: () => <p>No material selected</p> }));
const problem = {
  problemId: 'problem-1',
  userId: 'user',
  commandId: 'goal',
  question: 'Why did the count change?',
  problemClass: 'GENERAL',
  goalSourceId: 'goal-source',
  goalSourceRevisionId: 'goal-revision',
  goalEvidenceSpanId: 'goal-span',
  revision: 2,
  status: 'WAITING_EVIDENCE',
  latestEpisodeId: null,
  createdAtMs: 1,
  updatedAtMs: 1,
  sourceRefs: [],
  latestExecution: { executionId: 'execution-1', requestId: 'analysis-1' },
};
const waiting = {
  executionId: 'execution-1',
  problemId: 'problem-1',
  requestId: 'analysis-1',
  revision: 4,
  state: 'WAITING_OBSERVATION',
  observationRequestRef: 'request-span',
  failureCode: null,
  outcomeState: 'UNKNOWN',
  output: null,
  analysisResult: null,
  episodeId: null,
  evidenceRefs: [{ sourceId: 'goal-source', sourceRevisionId: 'goal-revision', evidenceSpanId: 'goal-span' }],
  observation: {
    sourceId: 'request-source',
    sourceRevisionId: 'request-revision',
    evidenceSpanId: 'request-span',
    text: 'What changed in the count?',
    role: 'AGENT_GENERATED',
  },
  steps: [],
  methodVersion: 'BUILTIN_BASELINE_V1',
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  client.library.mockResolvedValue({ items: [], nextCursor: null });
  client.problems.mockResolvedValue({ items: [problem], nextCursor: null });
  client.problem.mockResolvedValue(problem);
  client.status.mockResolvedValue(waiting);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
const button = (text: string) => Array.from(container.querySelectorAll('button')).find((item) => item.textContent === text)!;
async function openProblem() {
  await act(async () => root.render(<ProblemAnalysisPanel locale="zh" revision="1" />));
  await act(async () => button(problem.question).click());
}
async function answer(text: string) {
  await act(async () => {
    const element = container.querySelector<HTMLTextAreaElement>('[aria-label="当前问题"] textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, text);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
it('saves the selected problem class from the new-question form', async () => {
  client.create.mockResolvedValue({ ...problem, problemClass: 'CHANGE_EXPLANATION_V1' });
  await act(async () => root.render(<ProblemAnalysisPanel locale="zh" revision="1" />));
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('details select')!;
    select.value = 'CHANGE_EXPLANATION_V1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const textarea = container.querySelector<HTMLTextAreaElement>('details textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Why did the count change?');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('保存问题').click());
  expect(client.create).toHaveBeenCalledWith(expect.objectContaining({ question: 'Why did the count change?', problemClass: 'CHANGE_EXPLANATION_V1' }));
});
it('preserves an observation draft across Workshop publication and binds one exact continuation', async () => {
  await openProblem();
  await answer('The count rose from 10 to 12.');
  await act(async () => root.render(<ProblemAnalysisPanel locale="zh" revision="2" />));
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="当前问题"] textarea')?.value).toBe('The count rose from 10 to 12.');
  client.continue.mockResolvedValue({ executionId: waiting.executionId });
  client.problem.mockResolvedValue({ ...problem, status: 'OPEN', latestEpisodeId: 'episode-1', revision: 4 });
  client.status.mockResolvedValue({
    ...waiting,
    state: 'SUCCEEDED',
    episodeId: 'episode-1',
    observation: null,
    output: {
      sourceId: 'output-source',
      sourceRevisionId: 'output-revision',
      evidenceSpanId: 'output-span',
      role: 'AGENT_GENERATED',
      text: 'Cause unknown; no evidence establishes a cause.',
    },
  });
  await act(async () => button('保存观察并继续').click());
  expect(client.continue).toHaveBeenCalledWith(
    'execution-1',
    expect.objectContaining({
      problemId: 'problem-1',
      requestRef: 'request-span',
      expectedExecutionRevision: 4,
      expectedProblemRevision: 2,
      answer: { kind: 'USER_TEXT', text: 'The count rose from 10 to 12.' },
    }),
  );
  expect(container.textContent).toContain('用户报告的效果：未知');
  expect(container.textContent).toContain('模型生成的分析');
  await answer('问题没有解决');
  await act(async () => button('保存结果反馈').click());
  expect(client.outcome).toHaveBeenCalledWith(
    'problem-1',
    expect.objectContaining({
      episodeId: 'episode-1',
      executionId: 'execution-1',
      expectedProblemRevision: 4,
      answer: { kind: 'USER_TEXT', text: '问题没有解决' },
    }),
  );
});
it('stops the exact current revision and reads owner state without resubmitting an analysis', async () => {
  await openProblem();
  client.cancel.mockResolvedValue({ ...waiting, state: 'CANCELLED', revision: 5 });
  client.status.mockResolvedValue({ ...waiting, state: 'CANCELLED', revision: 5, observation: null });
  await act(async () => button('停止分析').click());
  expect(client.cancel).toHaveBeenCalledWith('execution-1', 4);
  expect(container.textContent).toContain('已停止');
  await act(async () => button('刷新状态').click());
  expect(client.analyze).not.toHaveBeenCalled();
  await act(async () => button('查看步骤').click());
  expect(client.inspect).toHaveBeenCalledWith({ kind: 'capability-execution', id: 'execution-1' }, expect.any(HTMLElement));
});
it('shows actionable missing-model information without exposing internal failure codes', async () => {
  client.problem.mockResolvedValue({ ...problem, status: 'OPEN' });
  client.status.mockResolvedValue({ ...waiting, state: 'FAILED', failureCode: 'PROBLEM_ANALYSIS_PROFILE_REQUIRED', observation: null });
  await openProblem();
  expect(container.textContent).toContain('请在设置中配置并激活问题分析模型。');
  expect(container.textContent).not.toContain('PROBLEM_ANALYSIS_PROFILE_REQUIRED');
});

it.each([
  ['METHOD_NOT_APPLICABLE', '所选方法不适用于本次输入，已停止继续执行该方法。'],
  ['METHOD_APPLICABILITY_UNKNOWN', '目前无法判断所选方法是否适用于本次输入，已停止继续执行该方法。'],
])('shows semantic refusal without suggesting a model permission repair: %s', async (failureCode, message) => {
  client.problem.mockResolvedValue({ ...problem, status: 'OPEN' });
  client.status.mockResolvedValue({ ...waiting, state: 'FAILED', failureCode, observation: null });
  await openProblem();
  expect(container.textContent).toContain(message);
  expect(container.textContent).not.toContain(failureCode);
  expect(container.textContent).not.toContain('检查模型配置');
  expect(client.analyze).not.toHaveBeenCalled();
});

it('presents request acceptance without claiming the selected method is already applicable', async () => {
  client.status.mockResolvedValue({ ...waiting, state: 'ACCEPTED', observation: null });
  await openProblem();
  expect(container.textContent).toContain('所选方法的适用性将在执行前检查');
  expect(client.analyze).not.toHaveBeenCalled();
});

it('shows applicability before selecting one activated method and renders its declarative result', async () => {
  const capabilityId = crypto.randomUUID();
  client.library.mockResolvedValue({
    items: [
      {
        evaluationId: crypto.randomUUID(),
        capability: {
          capabilityId,
          title: 'Aligned comparison',
          active: true,
          usable: true,
          applicability: { requiredInputs: ['Two observations'], conditions: ['Same time basis'], exclusions: ['Unmatched units'] },
        },
      },
    ],
    nextCursor: null,
  });
  client.problem.mockResolvedValue({ ...problem, status: 'OPEN', latestExecution: null });
  client.analyze.mockImplementation(async () => {
    client.problem.mockResolvedValue({ ...problem, status: 'OPEN' });
    client.status.mockResolvedValue({
      ...waiting,
      state: 'SUCCEEDED',
      observation: null,
      output: { sourceId: 'report', sourceRevisionId: 'report-revision', evidenceSpanId: 'report-span', text: 'Aligned comparison', role: 'AGENT_GENERATED' },
      analysisResult: {
        summary: 'Aligned comparison',
        methodRef: { kind: 'LEARNED' },
        claims: [],
        counterEvidence: [],
        unresolved: [],
        limits: [],
        evidenceRefs: [],
        methodResult: {
          output: { delta: 2 },
          view: { components: [{ kind: 'card', title: 'Comparison', fields: [{ label: 'Difference', path: '/delta' }] }] },
        },
      },
    });
    return { executionId: 'execution-1' };
  });
  await openProblem();
  const select = container.querySelector<HTMLSelectElement>('[aria-label="当前问题"] select')!;
  await act(async () => {
    select.value = capabilityId;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(container.textContent).toContain('Same time basis');
  expect(container.textContent).toContain('不适用：Unmatched units');
  await act(async () => button('分析问题').click());
  expect(client.analyze).toHaveBeenCalledOnce();
  expect(client.analyze).toHaveBeenCalledWith(expect.objectContaining({ method: capabilityId }));
  expect(container.textContent).toContain('方法生成的分析');
  expect(container.querySelector('dd')?.textContent).toBe('2');
  expect(container.textContent).toContain('用户报告的效果：未知');
});

it.each(['continue', 'outcome'] as const)('recovers exact %s after committed state advances, without changing the answer role', async (kind) => {
  const succeeded = {
    ...waiting,
    state: 'SUCCEEDED',
    episodeId: 'episode-1',
    observation: null,
    output: { sourceId: 'output', sourceRevisionId: 'revision', evidenceSpanId: 'span', role: 'AGENT_GENERATED', text: 'Analysis' },
  };
  if (kind === 'outcome') client.status.mockResolvedValue(succeeded);
  await openProblem();
  await answer('问题已解决');
  const receipts = new Map<string, string>();
  client[kind].mockImplementation(async (_id, input) => {
    if (!receipts.has(input.requestId)) {
      receipts.set(input.requestId, JSON.stringify(input));
      client.problem.mockResolvedValue({ ...problem, revision: 8 });
      client.status.mockResolvedValue(succeeded);
      throw new ApiCommandOutcomeUnknown('/api/v1/problems', new TypeError('response lost after commit'));
    }
    expect(receipts.get(input.requestId)).toBe(JSON.stringify(input));
    return succeeded;
  });
  await act(async () => button(kind === 'continue' ? '保存观察并继续' : '保存结果反馈').click());
  expect(container.querySelector('fieldset')?.disabled).toBe(true);
  await act(async () => button('恢复上次提交结果').click());
  expect(receipts.size).toBe(1);
  expect(client[kind]).toHaveBeenCalledTimes(2);
  if (kind === 'continue') expect(client.outcome).not.toHaveBeenCalled();
});

it('blocks changed learning inputs until the original accepted command is recovered', async () => {
  await openProblem();
  let accepted: unknown;
  client.learn.mockImplementation(async (input) => {
    if (!accepted) {
      accepted = structuredClone(input);
      throw new ApiCommandOutcomeUnknown('/api/v1/improvements/capability-learning-attempts', new TypeError('lost'));
    }
    expect(input).toEqual(accepted);
    return { learningAttemptId: 'learning' };
  });
  await act(async () => button('学习新方法 · 训练预览').click());
  expect(container.querySelector('fieldset')?.disabled).toBe(true);
  await act(async () => button('恢复上次提交结果').click());
  expect(client.learn).toHaveBeenCalledTimes(2);
  expect(container.querySelector('fieldset')?.disabled).toBe(false);
});
