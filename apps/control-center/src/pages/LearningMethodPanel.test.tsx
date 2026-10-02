// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { CapabilityLearningView, LearningMethodOpportunity, ProblemThread } from '@sapilume/core/control-center/capability-contract';
import { capabilityClient } from '../api/capability-client';
import { LearningMethodPanel } from './LearningMethodPanel';
import { CapabilityLearningDetail } from './CapabilityLearningDetail';

const navigation = vi.hoisted(() => vi.fn());
vi.mock('react-router', () => ({ useNavigate: () => navigation }));
afterEach(() => {
  vi.restoreAllMocks();
  navigation.mockReset();
});
const opportunity = (): LearningMethodOpportunity => ({
  settledAttempts: 3,
  requiredAttempts: 3,
  ready: true,
  canLearn: true,
  modelConfigured: true,
  busy: false,
  currentMethod: { kind: 'BUILTIN_LEARNER', version: 'BUILTIN_LEARNER_V1', digest: 'a'.repeat(64) },
  slotRevision: 0,
  title: null,
});
function detail(): CapabilityLearningView {
  return {
    learningAttemptId: crypto.randomUUID(),
    problemId: crypto.randomUUID(),
    state: 'REJECTED',
    revision: 2,
    reasonCode: 'WINDOW_UNAVAILABLE',
    explanation: null,
    createdAtMs: 1,
    updatedAtMs: 2,
    qualification: 'UNQUALIFIED',
    preview: null,
    productChange: null,
    outputRole: 'LEARNING_METHOD',
    methodRef: null,
    learningMethod: {
      state: 'EVIDENCE_UNAVAILABLE',
      title: 'Input check learner',
      completedTrainingAttempts: 0,
      completedAttempts: 0,
      requiredAttempts: 24,
      minimumDays: 1632,
      validUntilMs: Date.now() + 86400000,
      budgetWait: false,
      modelCalls: 1,
      tokens: null,
      activation: null,
    },
  };
}
async function mount(component: React.ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(component));
  return {
    container,
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

it('starts a learner from explicit user text and the exact newly saved goal refs', async () => {
  vi.spyOn(capabilityClient, 'learningMethodOpportunity').mockResolvedValue(opportunity());
  const result = detail(),
    problem = {
      problemId: result.problemId,
      goalSourceId: crypto.randomUUID(),
      goalSourceRevisionId: crypto.randomUUID(),
      goalEvidenceSpanId: crypto.randomUUID(),
    } as ProblemThread,
    create = vi.spyOn(capabilityClient, 'create').mockResolvedValue(problem),
    learn = vi.spyOn(capabilityClient, 'learn').mockResolvedValue(result);
  const view = await mount(<LearningMethodPanel locale="zh" epoch={0} />);
  try {
    const input = view.container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, '先检查时间窗口再构建方法');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const button = [...view.container.querySelectorAll('button')].find((item) => item.textContent === '改进学习流程')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ question: '先检查时间窗口再构建方法', sourceRefs: [] }));
    expect(learn).toHaveBeenCalledWith(
      expect.objectContaining({
        evaluationWindowDays: 30,
        target: {
          kind: 'LEARNING_METHOD',
          problemId: problem.problemId,
          goalEvidenceRefs: [{ sourceId: problem.goalSourceId, sourceRevisionId: problem.goalSourceRevisionId, evidenceSpanId: problem.goalEvidenceSpanId }],
        },
      }),
    );
    expect(navigation).toHaveBeenCalledWith(`/improvements?learning=${result.learningAttemptId}`);
  } finally {
    await view.close();
  }
});

it('displays the real fixed denominator and unknown cost without enabling an unavailable learner', async () => {
  const result = detail();
  vi.spyOn(capabilityClient, 'learning').mockResolvedValue(result);
  const activation = vi.spyOn(capabilityClient, 'activateLearningMethod');
  const view = await mount(<CapabilityLearningDetail id={result.learningAttemptId} locale="zh" />);
  try {
    expect(view.container.textContent).toContain('独立比较：0 / 24');
    expect(view.container.textContent).toContain('证据不可用');
    expect(view.container.textContent).toContain('token：未知');
    expect(view.container.textContent).not.toContain('预览已不可读取');
    expect([...view.container.querySelectorAll('button')].some((item) => item.textContent === '启用学习流程')).toBe(false);
    expect(activation).not.toHaveBeenCalled();
  } finally {
    await view.close();
  }
});

it('activates only the qualified learner revision and refreshes its current slot', async () => {
  const result = detail(),
    candidateId = crypto.randomUUID(),
    evaluationId = crypto.randomUUID();
  result.state = 'PREVIEW_READY';
  result.learningMethod = {
    ...result.learningMethod!,
    state: 'QUALIFIED',
    completedTrainingAttempts: 6,
    completedAttempts: 24,
    tokens: 140,
    activation: { candidateId, evaluationId, title: 'Input check learner', slotRevision: 2, active: false, validUntilMs: Date.now() + 86400000 },
  };
  vi.spyOn(capabilityClient, 'learning')
    .mockResolvedValueOnce(result)
    .mockResolvedValue({
      ...result,
      learningMethod: { ...result.learningMethod, activation: { ...result.learningMethod.activation!, active: true, slotRevision: 3 } },
    });
  const activate = vi.spyOn(capabilityClient, 'activateLearningMethod').mockResolvedValue({ candidateId, evaluationId, slotRevision: 3 }),
    view = await mount(<CapabilityLearningDetail id={result.learningAttemptId} locale="zh" />);
  try {
    const button = [...view.container.querySelectorAll('button')].find((item) => item.textContent === '启用学习流程')!;
    await act(async () => button.click());
    expect(activate).toHaveBeenCalledWith(candidateId, expect.objectContaining({ evaluationId, expectedSlotRevision: 2 }));
    expect(view.container.textContent).toContain('已用于后续方法构建');
    expect(view.container.textContent).not.toContain('预览已不可读取');
  } finally {
    await view.close();
  }
});
