import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { HISTORY_READER_CALL_TIMEOUT_MS } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import { CodexAppServerClient } from './codex-app-server-client.js';
import { CodexConversationHistoryReader } from './codex-conversation-history-reader.js';
import { CodexNativeHistorySource } from './codex-native-history-source.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';

const TEXT = 'synthetic-汉🙂𠮷�-history';
const server = `
const readline = require('node:readline');
const { writeFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const [mode, marker] = process.argv.slice(1);
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', async line => {
  const request = JSON.parse(line);
  if (!request.id) return;
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: request.id, result: {} }) + '\\n');
    return;
  }
  const bytes = Buffer.from(JSON.stringify({ id: request.id, result: { thread: {
    id: 'synthetic-session', cliVersion: '0.147.0', turns: [{ id: 'synthetic-turn', itemsView: 'full',
    items: [{ id: 'message', type: 'userMessage', content: [{ type: 'text', text: ${JSON.stringify(TEXT)} }] }] }]
  } } }) + '\\r\\n');
  if (mode === 'whole') process.stdout.write(bytes);
  else if (mode === 'split') {
    const split = bytes.indexOf(Buffer.from('汉')) + 1;
    process.stdout.write(bytes.subarray(0, split));
    await delay(80);
    process.stdout.write(bytes.subarray(split));
  } else if (mode === 'bytewise') {
    for (const byte of bytes) {
      await new Promise((resolve, reject) => process.stdout.write(Buffer.from([byte]), error => error ? reject(error) : resolve()));
      await delay(1);
    }
  } else {
    const output = mode === 'invalid' ? [0xe6, 0x41, 0x89] : mode === 'overlong' ? [0xc0, 0xaf] :
      mode === 'truncated' ? [0xf0, 0x9f] : [0x7b, 0x22, 0x69];
    process.stdout.end(Buffer.from(output));
  }
});
lines.on('close', () => { writeFileSync(marker, 'closed'); process.exit(0); });
`;

it.each(['whole', 'split', 'bytewise', 'invalid', 'overlong', 'truncated', 'half-line'])(
  'runs the actual platform child/client/history/fidelity chain: %s',
  async (mode) => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-utf8-'));
    try {
      const marker = join(directory, 'closed');
      const client = new CodexAppServerClient({
        executable: process.execPath,
        args: ['-e', server, mode, marker],
        codexHome: directory,
        processLifecycle: createCodexPlatformPolicy().processLifecycle,
      });
      const fallback = {
        listSessions: vi.fn(async () => []),
        read: vi.fn(async () => {
          throw new Error('unexpected native history fallback');
        }),
      };
      const reader = new CodexConversationHistoryReader(new CodexNativeHistorySource(client, fallback));
      const input = {
        nativeSessionId: 'synthetic-session',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
        cursor: null,
        maxBytes: 100_000,
      };
      if (['whole', 'split', 'bytewise'].includes(mode)) {
        const ranges = await reader.describeRanges({ ...input, maxRanges: 10 });
        const events = await reader.readRangeEvents({ ...input, nativeRangeKey: 'turn:synthetic-turn', maxEvents: 10 });
        expect(events.events.map(({ payload }) => payload)).toEqual([TEXT]);
        expect(ranges.ranges).toEqual([expect.objectContaining({ fidelity: 'ORIGINAL_COMPLETE', missingReason: null })]);
      } else {
        await expect(reader.describeRanges({ ...input, maxRanges: 10 })).rejects.toThrow('CODEX_APP_SERVER_PROTOCOL_INVALID');
      }
      expect(fallback.read).not.toHaveBeenCalled();
      if (process.platform !== 'win32') expect(readFileSync(marker, 'utf8')).toBe('closed');
    } catch (error) {
      cleanupAndRethrow(error, 'Codex UTF8 test and isolated directory cleanup failed', [() => rmSync(directory, { recursive: true, force: true })]);
    }
    rmSync(directory, { recursive: true, force: true });
  },
);
