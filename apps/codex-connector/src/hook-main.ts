import { parseCodexHookPayload } from './codex-codec.js';

/**
 * Generous bound so a hostile or broken stdin cannot grow without limit;
 * real hook payloads are a few KiB. Frozen after F0-12 measurement.
 */
export const HOOK_PAYLOAD_MAX_BYTES = 8 * 1024 * 1024;

const EMPTY_HOOK_RESPONSE = '{}';

function readStdinBounded(maxBytes: number): Promise<string> {
  return new Promise((resolveRead, rejectRead) => {
    const chunks: Buffer[] = [];
    let total = 0;
    process.stdin.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectRead(new Error('hook payload exceeds the bounded size'));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.once('end', () => resolveRead(Buffer.concat(chunks).toString('utf8')));
    process.stdin.once('error', rejectRead);
  });
}

/**
 * The stateless Hook bridge (F0-04): parse and validate the Codex payload,
 * then answer with the empty object. Nothing is persisted and no event route
 * exists yet — that path arrives with F0-06/F0-07 against real permissions.
 *
 * Fail-open discipline: stdout only ever carries the hook response, the
 * process always exits 0 (a non-zero exit would block prompts or force
 * continuations), and diagnostics go to stderr only.
 */
export async function runHookMain(): Promise<void> {
  // If Codex goes away (timeout/kill), writing the response raises EPIPE;
  // the bridge must still exit 0 so Codex is never blocked by us.
  process.stdout.on('error', () => undefined);
  let raw: string;
  try {
    raw = await readStdinBounded(HOOK_PAYLOAD_MAX_BYTES);
  } catch (error) {
    process.stderr.write(`sapilume-codex hook: ${(error as Error).message}\n`);
    process.stdout.write(`${EMPTY_HOOK_RESPONSE}\n`);
    return;
  }
  try {
    parseCodexHookPayload(raw);
  } catch (error) {
    process.stderr.write(`sapilume-codex hook: ${(error as Error).message}\n`);
  }
  process.stdout.write(`${EMPTY_HOOK_RESPONSE}\n`);
}
