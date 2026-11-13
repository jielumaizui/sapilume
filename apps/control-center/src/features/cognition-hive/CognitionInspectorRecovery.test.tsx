// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cognitionCommandResume, rememberCognitionCommand, type ResumableCognitionCommand } from '../../api/cognition-command-resume';
import { ApiCommandError } from '../../api/transport';
import { CognitionInspectorContent } from './CognitionInspectorContent';
import { sessionFixture } from '../../test-support/session-fixture';
import { InspectorOutlet } from '../../app/inspector/InspectorOutlet';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  submit: vi.fn(),
  explanation: vi.fn(),
  pack: null as string | null,
  session: null as ReturnType<typeof sessionFixture> | null,
  descriptor: { kind: 'cognition' as const, id: 'a' },
}));
vi.mock('../../api/workshop-client', () => ({ workshopClient: { cognitionCommandReceipt: mocks.read, submitCognitionCommand: mocks.submit } }));
vi.mock('../../api/hive-client', () => ({
  hiveClient: {
    cognitionDetail: async (id: string) => ({
      cognitionId: id,
      cognitiveRevisionId: `revision-${id}`,
      statement: `Statement ${id}`,
      type: 'WorldClaim',
      applicability: { summary: 'Synthetic' },
      allowedInfluence: ['RETRIEVAL'],
      provenanceHealth: 'HEALTHY',
      sourceIds: [],
      createdByOperationId: null,
      evidenceRefs: [],
      contextPackId: mocks.pack,
      judgmentStandard: null,
      quality: { freshness: 'FRESH', findings: [], findingCount: 0, findingsTruncated: false, evaluatedAtMs: 1 },
    }),
  },
}));
vi.mock('../../api/context-client', () => ({ contextClient: { contextPackExplanation: mocks.explanation } }));
vi.mock('../../inspector/InspectorProvider', () => ({
  useInspector: () => ({ descriptor: mocks.descriptor, closeInspector: vi.fn(), openInspector: vi.fn() }),
}));
vi.mock('../../session/SessionProvider', () => ({ useSession: () => ({ session: mocks.session }) }));
vi.mock('../../preferences/UiPreferencesProvider', () => ({ useUiPreferences: () => ({ resolvedTheme: 'dawn', setThemePreference: vi.fn() }) }));
vi.mock('../cognition-workshop/JudgmentStandardEditor', () => ({ JudgmentStandardEditor: () => null }));

let root: Root;
let container: HTMLDivElement;
const command = (overrides: Partial<ResumableCognitionCommand> = {}): ResumableCognitionCommand => ({
  action: 'CORRECT',
  commandText: 'Retained draft',
  cognitionId: 'a',
  expectedRevisionId: 'frozen-revision',
  idempotencyKey: 'frozen-key',
  sessionId: 'session-1',
  useForEvolution: true,
  ...overrides,
});
const finalReceipt = {
  outcome: 'FINAL',
  finalResult: 'SAVED',
  commandId: 'accepted-command',
  operationId: 'accepted-operation',
  detailCode: 'COGNITION_CORRECTED',
  cognitionId: 'a',
  userAction: null,
};
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function render(id = 'a', key = id) {
  await act(async () => root.render(<CognitionInspectorContent key={key} cognitionId={id} />));
}
async function tick(ms = 300) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
function button(label: string) {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent === label);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  window.localStorage.clear();
  mocks.session = sessionFixture();
  mocks.pack = null;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

async function renderOutlet() {
  await act(async () => {
    root.render(<InspectorOutlet />);
    await import('../../app/inspector/InspectorPanel');
  });
}

it.each(['installation', 'user', 'session', 'permissionGeneration', 'deletionGeneration', 'schemaVersion'] as const)(
  'destroys the actual Cognition dialog when the %s boundary changes',
  async (boundary) => {
    await renderOutlet();
    await act(async () => button('Correct').click());
    expect(document.querySelector('dialog[open]')).not.toBeNull();
    const current = mocks.session!;
    if (boundary === 'installation') mocks.session = { ...current, installationId: 'changed-installation' };
    else if (boundary === 'user') mocks.session = { ...current, userControl: { ...current.userControl, userId: 'changed-user' } };
    else if (boundary === 'session') mocks.session = { ...current, sessionId: 'changed-session' };
    else
      mocks.session = {
        ...current,
        readModels: { ...current.readModels, hive: { ...current.readModels.hive, [boundary]: current.readModels.hive[boundary] + 1 } },
      };
    await renderOutlet();
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  },
);

it.each(['displayCacheGeneration', 'ownerWatermark'] as const)(
  'preserves the dialog and cancels old Context explanation when only %s changes',
  async (field) => {
    mocks.pack = 'old-pack';
    const explanation = deferred<never>();
    mocks.explanation.mockReturnValue(explanation.promise);
    await renderOutlet();
    await act(async () => button('Show this Context explanation').click());
    await act(async () => button('Correct').click());
    const signal = mocks.explanation.mock.calls[0]![2] as AbortSignal;
    const current = mocks.session!;
    mocks.session = { ...current, readModels: { ...current.readModels, hive: { ...current.readModels.hive, [field]: current.readModels.hive[field] + 1 } } };
    mocks.pack = 'new-pack';
    await renderOutlet();
    expect(signal.aborted).toBe(true);
    expect(document.querySelector('dialog[open]')).not.toBeNull();
    await act(async () => explanation.reject(new Error('Late old explanation error')));
    expect(document.body.textContent).not.toContain('Late old explanation error');
    expect(button('Show this Context explanation').disabled).toBe(false);
    expect(mocks.submit).not.toHaveBeenCalled();
  },
);
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  window.localStorage.clear();
});

it('does not resubmit a late receipt404 after navigation and retains the original pointer', async () => {
  const read = deferred<never>();
  mocks.read.mockReturnValue(read.promise);
  rememberCognitionCommand(command());
  await render();
  await tick();
  expect(mocks.read).toHaveBeenCalledTimes(1);
  const signal = mocks.read.mock.calls[0]![1] as AbortSignal;
  await render('b');
  expect(signal.aborted).toBe(true);
  await act(async () => read.reject(new ApiCommandError('NOT_FOUND', 404, undefined)));
  expect(mocks.submit).not.toHaveBeenCalled();
  expect(cognitionCommandResume('a', 'session-1')?.command).toEqual(command());
  expect(container.textContent).toContain('Statement b');
});

it.each(['FINAL', 'PROCESSING'] as const)('ignores a late %s first-submit result after navigation and retires only a known final pointer', async (outcome) => {
  rememberCognitionCommand(command({ sessionId: 'old-session' }));
  const post = deferred<unknown>();
  mocks.submit.mockReturnValue(post.promise);
  await render();
  await act(async () => button('Confirm action').click());
  expect(mocks.submit).toHaveBeenCalledTimes(1);
  const saved = cognitionCommandResume('a', 'session-1')!.command;
  await render('b');
  const independent = command({ cognitionId: 'b', idempotencyKey: 'independent-key' });
  rememberCognitionCommand(independent);
  await act(async () => post.resolve({ ...finalReceipt, outcome, finalResult: outcome === 'FINAL' ? 'SAVED' : null }));
  expect(cognitionCommandResume('a', 'session-1')?.command).toEqual(outcome === 'FINAL' ? undefined : saved);
  expect(cognitionCommandResume('b', 'session-1')?.command).toEqual(independent);
  expect(container.textContent).toContain('Statement b');
  expect(mocks.read).not.toHaveBeenCalled();
});

it('requires explicit reconfirmation after session replacement and never automatically reads or posts the old command', async () => {
  const read = deferred<never>();
  mocks.read.mockReturnValue(read.promise);
  rememberCognitionCommand(command());
  await render('a', 'session-1:a');
  await tick();
  mocks.session = { ...sessionFixture(), sessionId: 'session-2' };
  await render('a', 'session-2:a');
  await tick(2_000);
  expect(mocks.read).toHaveBeenCalledTimes(1);
  expect(mocks.submit).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('earlier browser session');
  expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Retained draft');
  expect((document.querySelector('input[type=checkbox]') as HTMLInputElement).checked).toBe(true);
});

it('replays a historical missing opt-in as false with the stored revision and key', async () => {
  const { useForEvolution: _absentOptIn, ...historical } = command();
  rememberCognitionCommand(historical);
  mocks.read.mockRejectedValue(new ApiCommandError('NOT_FOUND', 404, undefined));
  mocks.submit.mockResolvedValue(finalReceipt);
  await render();
  await tick();
  expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
    {
      operation: 'CORRECT',
      commandText: 'Retained draft',
      cognitionId: 'a',
      expectedRevisionId: 'frozen-revision',
      idempotencyKey: 'frozen-key',
      useForEvolution: false,
    },
    expect.any(AbortSignal),
  );
  expect(cognitionCommandResume('a', 'session-1')).toBeNull();
});

it('after replay409 only observes the original key even if its receipt is temporarily missing', async () => {
  rememberCognitionCommand(command());
  mocks.read.mockRejectedValue(new ApiCommandError('NOT_FOUND', 404, undefined));
  mocks.submit.mockRejectedValue(new ApiCommandError('COGNITION_COMMAND_IDEMPOTENCY_CONFLICT', 409, undefined));
  await render();
  await tick();
  await tick(2_000);
  expect(mocks.submit).toHaveBeenCalledTimes(1);
  expect(mocks.read.mock.calls.length).toBeGreaterThan(1);
  expect(cognitionCommandResume('a', 'session-1')?.command).toEqual(command());
  mocks.read.mockResolvedValue(finalReceipt);
  await tick(2_000);
  expect(mocks.submit).toHaveBeenCalledTimes(1);
  expect(cognitionCommandResume('a', 'session-1')).toBeNull();
  expect(document.body.textContent).toContain('original command result');
  expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Retained draft');
  expect((document.querySelector('input[type=checkbox]') as HTMLInputElement).checked).toBe(true);
});
