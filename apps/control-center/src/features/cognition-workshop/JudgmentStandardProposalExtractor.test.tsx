// @vitest-environment happy-dom

import { SourceDetailResponseSchema, SourceLibraryResponseSchema } from '@sapilume/core/control-center/sources-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JudgmentStandardProposalExtractor } from './JudgmentStandardProposalExtractor';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  sources: vi.fn(),
  sourceDetail: vi.fn(),
  submitCognitionCommand: vi.fn(),
  cognitionCommandReceipt: vi.fn(),
  observeDurableOperation: vi.fn(),
}));

vi.mock('../../api/judgment-client', () => ({ judgmentClient: { settings: mocks.settings } }));
vi.mock('../../api/sources-client', () => ({ sourcesClient: { sources: mocks.sources, sourceDetail: mocks.sourceDetail } }));
vi.mock('../../api/workshop-client', () => ({
  workshopClient: { submitCognitionCommand: mocks.submitCognitionCommand, cognitionCommandReceipt: mocks.cognitionCommandReceipt },
}));
vi.mock('../durable-operation-observation', () => ({ observeDurableOperation: mocks.observeDurableOperation }));

const sourcePage = SourceLibraryResponseSchema.parse({
  rows: [
    {
      sourceId: 'source-1',
      sourceKind: 'USER_COMMAND',
      originAgentId: null,
      latestRevisionId: 'revision-1',
      latestRevisionSeq: 1,
      latestRevisionKind: 'USER_COMMAND_RECORDED',
      displayName: 'Decision episode one',
      folderId: null,
      folderPath: null,
      organizationRevision: 1,
      receivedAtMs: 1,
      sourceGeneration: 1,
      lifecycleState: 'ACTIVE',
      evidenceSpanCount: 1,
      referencedOperationCount: 0,
      coverageState: 'WAITING',
    },
  ],
  totalCount: 1,
  nextCursor: null,
  exactQuoteReadiness: 'CURRENT',
  readModel: {
    schemaVersion: 1,
    ownerWatermark: 1,
    latestWrittenOwnerWatermark: 1,
    displayCacheGeneration: 1,
    permissionGeneration: 1,
    deletionGeneration: 0,
    readiness: 'CURRENT',
    backlogCount: 0,
    lastErrorCode: null,
  },
});

const sourceDetail = SourceDetailResponseSchema.parse({
  sourceId: 'source-1',
  sourceKind: 'USER_COMMAND',
  sourceGeneration: 1,
  lifecycleState: 'ACTIVE',
  organization: { displayName: 'Decision episode one', folderId: null, organizationRevision: 1 },
  latestRevision: { sourceRevisionId: 'revision-1', revisionSeq: 1, revisionKind: 'USER_COMMAND_RECORDED', receivedAtMs: 1 },
  representation: null,
  conversation: null,
  web: null,
  spans: [
    {
      evidenceSpanId: 'span-1',
      sourceRevisionId: 'revision-1',
      role: 'USER',
      startUtf8Byte: 0,
      endUtf8Byte: 57,
      quoteSha256: 'a'.repeat(64),
      lineStart: 1,
      lineEnd: 1,
      quote: 'Always compare reversal cost before choosing a dependency.',
    },
  ],
  evidenceSpanCount: 1,
  nextSpanCursor: null,
  focusedSpanId: null,
});

async function chooseFirstEvidence(container: HTMLDivElement) {
  const source = container.querySelector('select');
  if (source === null) throw new Error('source selector missing');
  await act(async () => {
    source.value = 'source-1';
    source.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const evidence = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (evidence === null) throw new Error('evidence checkbox missing');
  expect(container.textContent).toContain('User wording');
  expect(container.textContent).not.toContain('USER ·');
  await act(async () => evidence.click());
}

async function submitProposal(container: HTMLDivElement) {
  const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Form structured proposal');
  if (submit === undefined) throw new Error('proposal action missing');
  await act(async () => submit.click());
}

describe('JudgmentStandardProposalExtractor', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.settings.mockResolvedValue({
      p5Enabled: true,
      p5Revision: 1,
      judgmentStandardFormationEnabled: true,
      judgmentStandardFormationRevision: 1,
      decisionSupportEnabled: false,
      decisionSupportRevision: 0,
      proactiveReviewEnabled: false,
      proactiveReviewRevision: 0,
      disabledReviewKinds: [],
      disabledReviewKindsRevision: 0,
      restoreEpoch: 0,
    });
    mocks.sources.mockResolvedValue(sourcePage);
    mocks.sourceDetail.mockResolvedValue(sourceDetail);
    mocks.submitCognitionCommand.mockResolvedValue({
      outcome: 'FINAL',
      operationId: 'operation-1',
      commandId: 'command-1',
      finalResult: 'SAVED_WITH_LIMITS',
      cognitionId: null,
      detailCode: 'JUDGMENT_STANDARD_PROPOSAL_DEFERRED',
      userAction: null,
    });
    mocks.observeDurableOperation.mockResolvedValue({ kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('submits selected exact spans through the dedicated extraction purpose and reports the Workshop-only result', async () => {
    const onSubmitted = vi.fn();
    await act(async () => root.render(<JudgmentStandardProposalExtractor locale="en" revision={0} onSubmitted={onSubmitted} />));
    await chooseFirstEvidence(container);
    await submitProposal(container);

    expect(mocks.submitCognitionCommand).toHaveBeenCalledWith({
      operation: 'DISTILL',
      commandText: 'Extract a judgment-standard proposal from the selected exact evidence.',
      evidenceRefs: ['span-1'],
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
      idempotencyKey: expect.stringMatching(/^judgment-standard-extraction-/u),
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Proposal saved, but it is not currently admissible.');
    expect(onSubmitted).toHaveBeenCalledTimes(1);
  });

  it('does not expose proposal submission while formation is disabled', async () => {
    mocks.settings.mockResolvedValue({
      p5Enabled: false,
      p5Revision: 0,
      judgmentStandardFormationEnabled: false,
      judgmentStandardFormationRevision: 0,
      decisionSupportEnabled: false,
      decisionSupportRevision: 0,
      proactiveReviewEnabled: false,
      proactiveReviewRevision: 0,
      disabledReviewKinds: [],
      disabledReviewKindsRevision: 0,
      restoreEpoch: 0,
    });
    await act(async () => root.render(<JudgmentStandardProposalExtractor locale="en" revision={0} onSubmitted={() => undefined} />));
    expect(container.textContent).toContain('Enable judgment standards first.');
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Form structured proposal')).toBe(false);
    expect(mocks.submitCognitionCommand).not.toHaveBeenCalled();
  });

  it('presents the empty eligible workflow in Chinese without inventing Sources', async () => {
    mocks.sources.mockResolvedValue({ ...sourcePage, rows: [], totalCount: 0 });
    await act(async () => root.render(<JudgmentStandardProposalExtractor locale="zh" revision={0} onSubmitted={() => undefined} />));

    expect(container.textContent).toContain('从来源形成标准提案');
    expect(container.textContent).toContain('没有可用的本地来源');
    expect(container.textContent).toContain('尚未选择证据');
    expect(container.textContent).toContain('结构门需要至少 3 个独立情节和 2 个来源组');
    expect(container.querySelector<HTMLButtonElement>('button.primary')?.disabled).toBe(true);
  });

  it('paginates active Sources and exact spans while keeping removable selections explicit', async () => {
    mocks.sources.mockResolvedValueOnce({ ...sourcePage, nextCursor: 'source-page-2' }).mockResolvedValueOnce({
      ...sourcePage,
      rows: [{ ...sourcePage.rows[0]!, sourceId: 'source-2', displayName: null }],
      nextCursor: null,
    });
    mocks.sourceDetail.mockResolvedValueOnce({ ...sourceDetail, nextSpanCursor: 'span-page-2' }).mockResolvedValueOnce({
      ...sourceDetail,
      spans: [
        {
          ...sourceDetail.spans[0]!,
          evidenceSpanId: 'span-2',
          quote: 'Require an observable rollback before changing the owner.',
        },
      ],
      nextSpanCursor: null,
    });

    await act(async () => root.render(<JudgmentStandardProposalExtractor locale="en" revision={0} onSubmitted={() => undefined} />));
    const loadSources = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Load more Sources');
    if (loadSources === undefined) throw new Error('Source pagination action missing');
    await act(async () => loadSources.click());
    expect(container.querySelector('option[value="source-2"]')?.textContent).toBe('source-2');

    const source = container.querySelector('select');
    if (source === null) throw new Error('source selector missing');
    await act(async () => {
      source.value = 'source-1';
      source.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const loadEvidence = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Load more evidence');
    if (loadEvidence === undefined) throw new Error('evidence pagination action missing');
    await act(async () => loadEvidence.click());
    expect(container.textContent).toContain('Require an observable rollback');

    const evidence = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (evidence === null) throw new Error('evidence checkbox missing');
    await act(async () => evidence.click());
    const remove = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Remove');
    if (remove === undefined) throw new Error('selected evidence removal missing');
    await act(async () => remove.click());
    expect(container.textContent).toContain('No evidence selected.');
  });

  it('observes a processing command to its final saved receipt', async () => {
    const onSubmitted = vi.fn();
    mocks.submitCognitionCommand.mockResolvedValue({ outcome: 'PROCESSING', operationId: 'operation-2', commandId: 'command-2' });
    mocks.observeDurableOperation.mockResolvedValue({
      kind: 'FINAL',
      receipt: {
        outcome: 'FINAL',
        operationId: 'operation-2',
        commandId: 'command-2',
        finalResult: 'SAVED',
        cognitionId: 'cognition-1',
        detailCode: null,
        userAction: null,
      },
    });

    await act(async () => root.render(<JudgmentStandardProposalExtractor locale="en" revision={0} onSubmitted={onSubmitted} />));
    await chooseFirstEvidence(container);
    await submitProposal(container);

    expect(mocks.observeDurableOperation).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Proposal saved to Workshop for review.');
    expect(container.textContent).toContain('No evidence selected.');
    expect(onSubmitted).toHaveBeenCalledTimes(1);
  });

  it('keeps the selection and processing receipt when bounded observation pauses', async () => {
    const onSubmitted = vi.fn();
    mocks.submitCognitionCommand.mockResolvedValue({ outcome: 'PROCESSING', operationId: 'operation-3', commandId: 'command-3' });
    mocks.observeDurableOperation.mockImplementationOnce(async (options: { onTransientError: (failure: unknown) => void }) => {
      options.onTransientError(new Error('transient receipt read failed'));
      return { kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' };
    });

    await act(async () => root.render(<JudgmentStandardProposalExtractor locale="en" revision={0} onSubmitted={onSubmitted} />));
    await chooseFirstEvidence(container);
    await submitProposal(container);

    expect(container.querySelector('[role="status"]')?.textContent).toBe('Forming proposal…');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed.');
    expect(container.textContent).toContain('Always compare reversal cost');
    expect(onSubmitted).not.toHaveBeenCalled();

    await submitProposal(container);
    const firstKey = mocks.submitCognitionCommand.mock.calls[0]?.[0]?.idempotencyKey;
    const secondKey = mocks.submitCognitionCommand.mock.calls[1]?.[0]?.idempotencyKey;
    expect(secondKey).toBe(firstKey);
  });

  it('surfaces Source discovery and command failures without claiming submission', async () => {
    mocks.sources.mockRejectedValueOnce(new Error('Source read failed'));
    await act(async () => root.render(<JudgmentStandardProposalExtractor locale="en" revision={0} onSubmitted={() => undefined} />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed.');

    mocks.sources.mockResolvedValueOnce(sourcePage);
    await act(async () => root.render(<JudgmentStandardProposalExtractor locale="en" revision={1} onSubmitted={() => undefined} />));
    await chooseFirstEvidence(container);
    mocks.submitCognitionCommand.mockRejectedValueOnce(new Error('command failed'));
    await submitProposal(container);

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed.');
    expect(container.textContent).toContain('Always compare reversal cost');
  });
});
