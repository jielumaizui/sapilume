import {
  HermesExportRecordSchema,
  hermesExportSessionId,
  hermesTurnsFromExport,
  type HermesExportRecord,
  type HermesHistorySession,
  type HermesHistorySnapshot,
  type HermesHistorySource,
} from './hermes-conversation-history-reader.js';
import { ProcessHermesCliRunner, type HermesCliRunner } from './hermes-cli.js';
import { defaultHermesHome } from './hermes-paths.js';

const MAX_CLI_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 20_000;
const MAX_NATIVE_SESSION_ID_BYTES = 1_024;
const CLI_TIMEOUT_MS = 30_000;

function assertLive(input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): void {
  if (input.signal.aborted) throw new Error('HERMES_HISTORY_CANCELLED');
  if (Date.now() >= input.deadlineAtMs) throw new Error('HERMES_HISTORY_DEADLINE');
}

function assertSessionId(nativeSessionId: string): void {
  if (nativeSessionId.length === 0 || nativeSessionId.startsWith('-') || Buffer.byteLength(nativeSessionId, 'utf8') > MAX_NATIVE_SESSION_ID_BYTES) {
    throw new Error('HERMES_HISTORY_SESSION_INVALID');
  }
}

function parseJsonLines(raw: string): readonly HermesExportRecord[] {
  if (Buffer.byteLength(raw, 'utf8') > MAX_CLI_OUTPUT_BYTES) throw new Error('HERMES_HISTORY_OUTPUT_TOO_LARGE');
  const lines = raw.split(/\r?\n/u).filter((line) => line.length > 0);
  if (lines.length > MAX_SESSIONS) throw new Error('HERMES_SESSION_EXPORT_INVALID');
  return lines.map((line) => {
    try {
      const parsed = JSON.parse(line) as unknown;
      const record = parseRecord(parsed);
      const id = hermesExportSessionId(record);
      if (id.length === 0) throw new Error('empty session identity');
      return record;
    } catch {
      throw new Error('HERMES_SESSION_EXPORT_INVALID');
    }
  });
}

function parseRecord(raw: unknown): HermesExportRecord {
  const parsed = HermesExportRecordSchema.safeParse(raw);
  if (!parsed.success) throw new Error('HERMES_SESSION_EXPORT_INVALID');
  return parsed.data;
}

function updatedAtMs(record: HermesExportRecord): number {
  const fields = ['last_activity_at', 'ended_at', 'started_at'] as const;
  for (const field of fields) {
    const value = record[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value * 1_000);
  }
  return 0;
}

/** Calls only Hermes' documented public JSONL session export; state.db is never read. */
export class HermesNativeHistorySource implements HermesHistorySource {
  constructor(
    private readonly options: {
      readonly hermesHome?: string | undefined;
      readonly executable?: string | undefined;
      readonly runner?: HermesCliRunner | undefined;
    } = {},
  ) {}

  async listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly HermesHistorySession[]> {
    const records = await this.export([], input);
    const ids = new Set<string>();
    const sessions = records.map((record): HermesHistorySession => {
      const nativeSessionId = hermesExportSessionId(record);
      assertSessionId(nativeSessionId);
      if (ids.has(nativeSessionId)) throw new Error('HERMES_SESSION_EXPORT_DUPLICATE');
      ids.add(nativeSessionId);
      return { nativeSessionId, updatedAtMs: updatedAtMs(record) };
    });
    return sessions.sort(
      (left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0) || left.nativeSessionId.localeCompare(right.nativeSessionId, 'en'),
    );
  }

  async read(input: { nativeSessionId: string; signal: AbortSignal; deadlineAtMs: number }): Promise<HermesHistorySnapshot> {
    assertSessionId(input.nativeSessionId);
    const records = await this.export(['--session-id', input.nativeSessionId], input);
    if (records.length !== 1) throw new Error('HERMES_SESSION_EXPORT_INVALID');
    return {
      nativeSessionId: input.nativeSessionId,
      source: 'SESSION_EXPORT',
      turns: hermesTurnsFromExport(input.nativeSessionId, records[0]),
    };
  }

  private async export(args: readonly string[], input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly HermesExportRecord[]> {
    assertLive(input);
    const timeoutMs = Math.min(CLI_TIMEOUT_MS, Math.max(1, input.deadlineAtMs - Date.now()));
    const result = await (this.options.runner ?? new ProcessHermesCliRunner()).run({
      executable: this.options.executable ?? 'hermes',
      args: ['sessions', 'export', '-', ...args],
      hermesHome: this.options.hermesHome ?? defaultHermesHome(),
      timeoutMs,
      signal: input.signal,
    });
    if (process.platform === 'win32' && result.error !== null) throw result.error;
    assertLive(input);
    if (result.error !== null) throw result.error;
    if (result.output === null) throw new Error('HERMES_HISTORY_CLI_NOT_FOUND');
    return parseJsonLines(result.output);
  }
}
