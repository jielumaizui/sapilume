import { z } from 'zod';
import type { CodexHistorySnapshot, CodexHistorySession, CodexHistorySource, CodexHistoryTurn } from './codex-conversation-history-reader.js';

export const BASELINE_CODEX_THREAD_READ_CLI_VERSION = '0.147.0';
export type SupportedCodexThreadCliVersion = '0.146.0' | typeof BASELINE_CODEX_THREAD_READ_CLI_VERSION;

export class CodexThreadReadUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexThreadReadUnavailable';
  }
}

export class CodexRolloutUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexRolloutUnavailable';
  }
}

export interface CodexThreadReadClient {
  list(input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<readonly { readonly archived: boolean; readonly page: unknown }[]>;
  read(input: { readonly nativeSessionId: string; readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<unknown>;
}

export interface CodexRolloutSource {
  listSessions(input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<readonly CodexHistorySession[]>;
  read(input: { readonly nativeSessionId: string; readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<CodexHistorySnapshot>;
}

const textInputSchema = z.object({ type: z.literal('text'), text: z.string() }).passthrough();
const userMessageSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal('userMessage'),
    content: z.array(z.object({ type: z.string().min(1) }).passthrough()),
  })
  .passthrough();
const agentMessageSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal('agentMessage'),
    phase: z.string().nullable().optional(),
    text: z.string(),
  })
  .passthrough();
const threadItemSchema = z.object({ type: z.string().min(1) }).passthrough();
const turnSchema = z
  .object({
    id: z.string().min(1),
    startedAt: z.number().int().nullable().optional(),
    itemsView: z.string().optional().default('full'),
    items: z.array(threadItemSchema),
  })
  .passthrough();
const threadReadResponseSchema = z
  .object({
    thread: z
      .object({
        id: z.string().min(1),
        sessionId: z.string().min(1).optional(),
        cliVersion: z.string().min(1),
        turns: z.array(turnSchema),
      })
      .passthrough(),
  })
  .passthrough();
const threadListPageSchema = z
  .object({
    data: z.array(
      z
        .object({
          id: z.string().min(1),
          updatedAt: z.number().int().nullable().optional(),
        })
        .passthrough(),
    ),
    nextCursor: z.string().nullable(),
  })
  .passthrough();

function appendReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) reasons.push(reason);
}

function mapTurn(input: z.infer<typeof turnSchema>): CodexHistoryTurn {
  const reasons: string[] = [];
  const userMessages = input.items.flatMap((item) => {
    if (item.type !== 'userMessage') return [];
    const parsed = userMessageSchema.safeParse(item);
    if (!parsed.success) throw new Error('CODEX_THREAD_READ_INVALID');
    const textParts = parsed.data.content.flatMap((part) => {
      if (part.type !== 'text') return [];
      const parsed = textInputSchema.safeParse(part);
      if (!parsed.success) throw new Error('CODEX_THREAD_READ_INVALID');
      return [parsed.data.text];
    });
    return [{ textParts, hasNonText: textParts.length !== parsed.data.content.length }];
  });
  const agentMessages = input.items.flatMap((item) => {
    if (item.type !== 'agentMessage') return [];
    const parsed = agentMessageSchema.safeParse(item);
    if (!parsed.success) throw new Error('CODEX_THREAD_READ_INVALID');
    return [parsed.data];
  });
  if (userMessages.length > 1) appendReason(reasons, 'MULTIPLE_USER_MESSAGES_OMITTED');
  const user = userMessages[0];
  let userText: string | null = null;
  if (user !== undefined) {
    if (user.textParts.length > 0) userText = user.textParts.join('');
    if (user.hasNonText) {
      appendReason(reasons, 'NON_TEXT_USER_INPUT_OMITTED');
    }
  }
  const finalMessages = agentMessages.filter(({ phase }) => phase === 'final_answer');
  const selected = finalMessages.length > 0 ? finalMessages.at(-1) : agentMessages.at(-1);
  if (agentMessages.length > 1) appendReason(reasons, 'MULTIPLE_AGENT_MESSAGES_OMITTED');
  const assistantText = selected?.text.length === 0 ? null : (selected?.text ?? null);
  return {
    turnId: input.id,
    occurredAtMs: input.startedAt === null || input.startedAt === undefined ? null : input.startedAt * 1_000,
    userText,
    assistantText,
    missingReason: reasons.length === 0 ? null : reasons.join(';'),
  };
}

export class CodexNativeHistorySource implements CodexHistorySource {
  constructor(
    private readonly threadRead: CodexThreadReadClient,
    private readonly rollout: CodexRolloutSource,
    private readonly supportedThreadCliVersion: SupportedCodexThreadCliVersion = BASELINE_CODEX_THREAD_READ_CLI_VERSION,
  ) {}

  async listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly CodexHistorySession[]> {
    let pages: readonly { readonly archived: boolean; readonly page: unknown }[] = [];
    let appServerUnavailable = false;
    try {
      pages = await this.threadRead.list(input);
    } catch (error) {
      if (error instanceof CodexThreadReadUnavailable) appServerUnavailable = true;
      else throw error;
    }
    let rolloutSessions: readonly CodexHistorySession[] = [];
    try {
      rolloutSessions = await this.rollout.listSessions(input);
    } catch (error) {
      if (!(error instanceof CodexRolloutUnavailable) || appServerUnavailable) throw error;
    }
    if (appServerUnavailable) return rolloutSessions;
    const sessions = new Map<string, CodexHistorySession>();
    for (const session of rolloutSessions) sessions.set(session.nativeSessionId, session);
    const appServerIds = new Set<string>();
    for (const raw of pages) {
      const parsed = threadListPageSchema.safeParse(raw.page);
      if (!parsed.success) throw new Error('CODEX_THREAD_LIST_INVALID');
      for (const thread of parsed.data.data) {
        if (appServerIds.has(thread.id)) throw new Error('CODEX_THREAD_LIST_INVALID');
        appServerIds.add(thread.id);
        sessions.set(thread.id, {
          nativeSessionId: thread.id,
          archived: raw.archived,
          updatedAtMs: thread.updatedAt == null ? null : thread.updatedAt * 1_000,
        });
      }
    }
    return [...sessions.values()].sort(
      (left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0) || left.nativeSessionId.localeCompare(right.nativeSessionId, 'en'),
    );
  }

  async read(input: { nativeSessionId: string; signal: AbortSignal; deadlineAtMs: number }): Promise<CodexHistorySnapshot> {
    let raw: unknown;
    try {
      raw = await this.threadRead.read(input);
    } catch (error) {
      if (error instanceof CodexThreadReadUnavailable) return this.rollout.read(input);
      throw error;
    }
    const parsed = threadReadResponseSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.thread.id !== input.nativeSessionId ||
      (parsed.data.thread.sessionId !== undefined && parsed.data.thread.sessionId !== input.nativeSessionId)
    ) {
      throw new Error('CODEX_THREAD_READ_INVALID');
    }
    if (parsed.data.thread.cliVersion !== this.supportedThreadCliVersion) {
      return this.rollout.read(input);
    }
    if (parsed.data.thread.turns.some(({ itemsView }) => itemsView !== 'full')) {
      return this.rollout.read(input);
    }
    const turnIds = new Set(parsed.data.thread.turns.map(({ id }) => id));
    if (turnIds.size !== parsed.data.thread.turns.length) {
      throw new Error('CODEX_THREAD_READ_INVALID');
    }
    return {
      nativeSessionId: input.nativeSessionId,
      source: 'THREAD_READ',
      turns: parsed.data.thread.turns.map(mapTurn),
    };
  }
}
