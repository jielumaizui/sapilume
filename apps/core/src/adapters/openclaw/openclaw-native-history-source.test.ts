import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyEventContentCut } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { OpenClawConversationHistoryReader } from './openclaw-conversation-history-reader.js';
import { type OpenClawHistoryRunner, OpenClawNativeHistorySource, ProcessOpenClawHistoryRunner } from './openclaw-native-history-source.js';

const roots: string[] = [];
afterEach(() => {
  runAllCleanups(
    'OpenClaw history fixture cleanup failed',
    roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

function live() {
  return { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
}

const session = { key: 'agent:main:main', agentId: 'main', sessionId: 'transcript-1', updatedAt: 20 };
function runner(value: unknown, transcript?: string): OpenClawHistoryRunner {
  return {
    async list(input) {
      expect(input.executable).toBe('openclaw');
      return JSON.stringify(value);
    },
    async transcript(input) {
      expect(input.session).toEqual(session);
      if (transcript === undefined) throw new Error('OPENCLAW_TRANSCRIPT_UNAVAILABLE');
      return transcript;
    },
  };
}

function rawTranscript(root: string): string {
  return [
    JSON.stringify({ type: 'session', version: 4, id: 'transcript-1', timestamp: '2026-09-04T00:00:00.000Z', cwd: root }),
    JSON.stringify({ id: 'u', parentId: null, timestamp: '2026-07-01T00:00:00.020Z', type: 'message', message: { role: 'user', content: 'prompt' } }),
    JSON.stringify({ id: 'a', parentId: 'u', timestamp: '2026-07-01T00:00:00.010Z', type: 'message', message: { role: 'assistant', content: 'answer' } }),
    JSON.stringify({
      id: 'm',
      parentId: 'a',
      timestamp: '2026-07-01T00:00:00.030Z',
      type: 'custom',
      customType: 'openclaw:bootstrap-context:full',
      data: { runId: 'run-1', sessionId: 'transcript-1' },
    }),
  ].join('\n');
}

describe('OpenClaw public transcript history source', () => {
  it('discovers a current native session and fails when its raw transcript is unavailable', async () => {
    const source = new OpenClawNativeHistorySource({ runner: runner({ sessions: [session], hasMore: false }) });
    await expect(source.listSessions(live())).resolves.toEqual([{ nativeSessionId: session.key, transcriptSessionId: session.sessionId, updatedAtMs: 20 }]);
    await expect(source.read({ ...live(), nativeSessionId: session.key })).rejects.toThrow('OPENCLAW_TRANSCRIPT_UNAVAILABLE');
  });

  it('reads the exact public SDK transcript and retains original ranges', async () => {
    const source = new OpenClawNativeHistorySource({ runner: runner({ sessions: [session], hasMore: false }, rawTranscript('/isolated')) });
    await expect(source.read({ ...live(), nativeSessionId: session.key })).resolves.toMatchObject({
      nativeSessionId: session.key,
      source: 'PUBLIC_TRANSCRIPT_SDK',
      turns: [
        expect.objectContaining({ nativeTurnId: 'run-1', role: 'USER', text: 'prompt' }),
        expect.objectContaining({ nativeTurnId: 'run-1', role: 'ASSISTANT', text: 'answer' }),
      ],
    });
    const reader = new OpenClawConversationHistoryReader(source);
    const ranges = await reader.describeRanges({ ...live(), nativeSessionId: session.key, cursor: null, maxRanges: 10, maxBytes: 64 * 1024 });
    expect(ranges).toMatchObject({ complete: true, nextCursor: null });
    expect(ranges.ranges.map((range) => range.nativeRangeKey)).toEqual(['run:run-1:USER', 'run:run-1:ASSISTANT']);
    for (const [index, range] of ranges.ranges.entries()) {
      const page = await reader.readRangeEvents({
        ...live(),
        nativeSessionId: session.key,
        nativeRangeKey: range.nativeRangeKey,
        cursor: null,
        maxEvents: 10,
        maxBytes: 64 * 1024,
      });
      const event = {
        nativeTurnId: 'run-1',
        eventKind: index === 0 ? ('USER_PROMPT_SUBMITTED' as const) : ('ASSISTANT_STOP_OBSERVED' as const),
        payload: index === 0 ? 'prompt' : 'answer',
        occurredAtMs: Date.parse(index === 0 ? '2026-07-01T00:00:00.020Z' : '2026-07-01T00:00:00.010Z'),
        stopCycle: index === 0 ? null : 1,
      };
      expect(page).toEqual({ events: [event], complete: true, nextCursor: null });
      expect(range).toMatchObject({ fidelity: 'ORIGINAL_COMPLETE', plannedEventCount: 1, ...historyEventContentCut([event]) });
    }
  });

  it('rejects ambiguous, truncated, or malformed public session lists', async () => {
    for (const response of [
      { sessions: [session], hasMore: true },
      { sessions: [session, session], hasMore: false },
      { sessions: [{ ...session, agentId: '../private' }], hasMore: false },
      { sessions: [{ ...session, updatedAt: 'today' }], hasMore: false },
    ]) {
      await expect(new OpenClawNativeHistorySource({ runner: runner(response) }).listSessions(live())).rejects.toThrow('OPENCLAW_SESSION_LIST_INVALID');
    }
  });

  it('passes the caller deadline through both native reads', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(2);
    try {
      const source = new OpenClawNativeHistorySource({ runner: runner({ sessions: [session], hasMore: false }, rawTranscript('/isolated')) });
      await expect(source.listSessions({ signal: new AbortController().signal, deadlineAtMs: 1 })).rejects.toThrow('OPENCLAW_HISTORY_DEADLINE');
    } finally {
      clock.mockRestore();
    }
  });

  it('passes the caller deadline into transcript graph parsing', async () => {
    let reads = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (++reads <= 3 ? 0 : 2));
    try {
      const source = new OpenClawNativeHistorySource({ runner: runner({ sessions: [session], hasMore: false }, rawTranscript('/isolated')) });
      await expect(source.read({ signal: new AbortController().signal, nativeSessionId: session.key, deadlineAtMs: 1 })).rejects.toThrow(
        'OPENCLAW_HISTORY_DEADLINE',
      );
    } finally {
      clock.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')('resolves the installed package public export and reads multiple SDK pages', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-sdk-'));
    roots.push(root);
    const packageRoot = join(root, 'node_modules', 'openclaw');
    mkdirSync(join(packageRoot, 'dist'), { recursive: true });
    mkdirSync(join(root, 'bin'));
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: 'openclaw',
        type: 'module',
        exports: { './plugin-sdk/session-transcript-runtime': './dist/sdk.js' },
      }),
    );
    const entry = join(packageRoot, 'openclaw.mjs');
    writeFileSync(entry, '');
    chmodSync(entry, 0o755);
    writeFileSync(
      join(packageRoot, 'dist', 'sdk.js'),
      [
        'export async function readSessionTranscriptRawDelta(input) {',
        '  if (!input.cursor) return { kind: "page", events: [{ event: { type: "session" } }], cursor: "next", hasMore: true };',
        '  if (input.cursor === "next") return { kind: "page", events: [{ event: { type: "message" } }], cursor: "done", hasMore: false };',
        '  throw new Error("wrong cursor");',
        '}',
      ].join('\n'),
    );
    const executable = join(root, 'bin', 'openclaw');
    symlinkSync(entry, executable);
    const output = await new ProcessOpenClawHistoryRunner({ PATH: join(root, 'bin') }).transcript({ executable, session, ...live() });
    expect(
      output
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([{ type: 'session' }, { type: 'message' }]);

    const unrelatedBin = join(root, 'unrelated-bin');
    mkdirSync(unrelatedBin);
    const unrelatedExecutable = join(unrelatedBin, 'openclaw');
    writeFileSync(unrelatedExecutable, '');
    chmodSync(unrelatedExecutable, 0o755);
    await expect(
      new ProcessOpenClawHistoryRunner({ PATH: [unrelatedBin, join(root, 'bin')].join(delimiter) }).transcript({ executable: 'openclaw', session, ...live() }),
    ).rejects.toThrow('OPENCLAW_TRANSCRIPT_SDK_UNAVAILABLE');
  });
  it.each(['.cmd', '.ps1'])('uses the actual Windows %s command despite the adjacent extensionless npm shim', async (suffix) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume windows sdk '));
    roots.push(root);
    const packageRoot = join(root, 'node_modules', 'openclaw');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'openclaw', exports: { './plugin-sdk/session-transcript-runtime': './sdk.js' } }));
    writeFileSync(join(packageRoot, 'sdk.js'), '');
    for (const extension of ['', '.cmd', '.ps1']) {
      writeFileSync(join(root, 'openclaw' + extension), '');
      chmodSync(join(root, 'openclaw' + extension), 0o755);
    }
    const run = vi
      .fn()
      .mockResolvedValueOnce({ error: null, stdout: JSON.stringify(join(root, 'openclaw' + suffix)), stderr: '' })
      .mockResolvedValueOnce({ error: null, stdout: 'native transcript', stderr: '' });
    const runner = new ProcessOpenClawHistoryRunner({ PATH: root }, { run }, 'win32');
    await expect(runner.transcript({ executable: 'openclaw', session, ...live() })).resolves.toBe('native transcript');
    expect(Buffer.from(run.mock.calls[0]![0].invocation.args.at(-1), 'base64').toString('utf16le')).toContain('Get-Command');
    expect(JSON.parse(run.mock.calls[1]![0].invocation.env.SAPILUME_AGENT_CLI_ARGS_JSON)).toContain(
      pathToFileURL(realpathSync(join(packageRoot, 'sdk.js'))).href,
    );
    expect(run).toHaveBeenCalledTimes(2);
  });
});
