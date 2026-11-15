// @vitest-environment happy-dom

import type { CapabilityLearningView, LearningMethodOpportunity, ProblemThread } from '@sapilume/core/control-center/capability-contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { capabilityClient } from '../api/capability-client';
import { ApiCommandOutcomeUnknown } from '../api/transport';
import { CapabilityLearningDetail } from './CapabilityLearningDetail';
import { LearningMethodPanel } from './LearningMethodPanel';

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

it.each(['zh', 'en'] as const)('shows the initial estimate and current resource wait without activation in %s', async (locale) => {
  const result = detail();
  result.state = 'TRAINING';
  result.reasonCode = null;
  result.learningMethod = { ...result.learningMethod!, state: 'NOT_STARTED', budgetWait: true };
  vi.spyOn(capabilityClient, 'learning').mockResolvedValue(result);
  const view = await mount(<CapabilityLearningDetail id={result.learningAttemptId} locale={locale} />);
  try {
    expect(view.container.textContent).toContain(locale === 'zh' ? '创建时的预算估计：1632 天' : 'Initial budget estimate: 1632 days');
    expect(view.container.textContent).toContain(locale === 'zh' ? '等待预算或评估容量可用后继续' : 'Waiting for budget or evaluation capacity to continue');
    expect(view.container.textContent).not.toContain(locale === 'zh' ? '证据不可用' : 'Evidence unavailable');
    expect([...view.container.querySelectorAll('button')].some((item) => /启用学习流程|Activate learner/u.test(item.textContent ?? ''))).toBe(false);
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

it.each(['create', 'learn', 'rejected-learn'] as const)('recovers %s without duplicating the saved goal or accepted attempt', async (failureAt) => {
  vi.spyOn(capabilityClient, 'learningMethodOpportunity').mockResolvedValue(opportunity());
  const result = detail();
  const problem = { problemId: result.problemId, goalSourceId: 'source', goalSourceRevisionId: 'revision', goalEvidenceSpanId: 'span' } as ProblemThread;
  const creates = new Map<string, string>(),
    learns = new Map<string, string>();
  let failed = false;
  const create = vi.spyOn(capabilityClient, 'create').mockImplementation(async (input) => {
    const json = JSON.stringify(input);
    if (creates.has(input.requestId)) expect(creates.get(input.requestId)).toBe(json);
    creates.set(input.requestId, json);
    if (failureAt === 'create' && !failed) {
      failed = true;
      throw new ApiCommandOutcomeUnknown('/api/v1/problems', new TypeError('response lost'));
    }
    return problem;
  });
  const learn = vi.spyOn(capabilityClient, 'learn').mockImplementation(async (input) => {
    if (failureAt === 'rejected-learn' && !failed) {
      failed = true;
      throw new Error('admission rejected before commit');
    }
    const json = JSON.stringify(input);
    if (learns.has(input.requestId)) expect(learns.get(input.requestId)).toBe(json);
    learns.set(input.requestId, json);
    if (failureAt === 'learn' && !failed) {
      failed = true;
      throw new ApiCommandOutcomeUnknown('/api/v1/improvements/capability-learning-attempts', new TypeError('response lost'));
    }
    return result;
  });
  const view = await mount(<LearningMethodPanel locale="en" epoch={0} />);
  try {
    const button = (label: string) => [...view.container.querySelectorAll('button')].find((item) => item.textContent === label)!;
    await act(async () => {
      const input = view.container.querySelector('textarea')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Check time windows');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('Improve learning workflow').click());
    if (failureAt !== 'rejected-learn') expect(view.container.querySelector('fieldset')?.disabled).toBe(true);
    await act(async () => button(failureAt === 'rejected-learn' ? 'Improve learning workflow' : 'Recover previous submission').click());
    expect(creates.size).toBe(1);
    expect(learns.size).toBe(1);
    expect(create).toHaveBeenCalledTimes(failureAt === 'create' ? 2 : 1);
    expect(learn).toHaveBeenCalledTimes(failureAt === 'create' ? 1 : 2);
    expect(navigation).toHaveBeenCalledWith(`/improvements?learning=${result.learningAttemptId}`);
  } finally {
    await view.close();
  }
});

it('replays an uncertain rollback with its original slot revision', async () => {
  vi.spyOn(capabilityClient, 'learningMethodOpportunity').mockResolvedValue({
    ...opportunity(),
    currentMethod: { kind: 'LEARNED', capabilityRevisionId: 'method', digest: 'a'.repeat(64) },
  } as LearningMethodOpportunity);
  const receipts = new Map<string, string>();
  const rollback = vi.spyOn(capabilityClient, 'rollbackLearningMethod').mockImplementation(async (input) => {
    if (!receipts.has(input.commandId)) {
      receipts.set(input.commandId, JSON.stringify(input));
      throw new ApiCommandOutcomeUnknown('/api/v1/improvements/learning-methods/rollback', new TypeError('lost'));
    }
    expect(receipts.get(input.commandId)).toBe(JSON.stringify(input));
    return { slotRevision: 1, currentMethod: opportunity().currentMethod };
  });
  const view = await mount(<LearningMethodPanel locale="en" epoch={0} />);
  try {
    const button = (label: string) => [...view.container.querySelectorAll('button')].find((item) => item.textContent === label)!;
    await act(async () => button('Roll back learning workflow').click());
    await act(async () => button('Recover previous submission').click());
    expect(receipts.size).toBe(1);
    expect(rollback).toHaveBeenCalledTimes(2);
  } finally {
    await view.close();
  }
});
