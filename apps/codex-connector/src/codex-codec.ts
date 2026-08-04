import { z } from 'zod';

/**
 * Inbound Codex Hook payloads, verified against real Codex CLI 0.142.0
 * captures (test-fixtures/*-startup.json, *-resume.json,
 * user-prompt-submit.json) and the official hooks reference (Stop/SessionEnd
 * fixtures are doc-derived until the F0-12 authenticated acceptance run).
 *
 * Verified contract fact: the Codex Hook schema (0.142.0) provides NO stable
 * invocation/retry identity. The fixed retry semantics (detailed design
 * §10.2) are therefore: retries within one bridge process reuse the same
 * bridge_request_id and are idempotent, while every new Hook invocation is a
 * new observation that the core assigns the next stop_cycle to (F0-07 owns
 * that counter). This codec is pure: parsing never invents, derives or
 * mutates identity, so a replayed payload always produces the equal event.
 *
 * Unknown fields are stripped (Codex may add fields over time); content
 * events REQUIRE a native turn id — a payload without one is rejected and
 * must never be repaired with synthetic identity (detailed design §10).
 */
const commonFields = {
  session_id: z.string().min(1),
  cwd: z.string().min(1),
  model: z.string().min(1).optional(),
  transcript_path: z.string().nullable().optional(),
  permission_mode: z.string().optional(),
};

const sessionStartPayloadSchema = z.object({
  ...commonFields,
  hook_event_name: z.literal('SessionStart'),
  source: z.enum(['startup', 'resume', 'clear', 'compact']),
});

const userPromptSubmitPayloadSchema = z.object({
  ...commonFields,
  hook_event_name: z.literal('UserPromptSubmit'),
  turn_id: z.string().min(1),
  prompt: z.string(),
});

const stopPayloadSchema = z.object({
  ...commonFields,
  hook_event_name: z.literal('Stop'),
  turn_id: z.string().min(1),
  stop_hook_active: z.boolean(),
  last_assistant_message: z.string().nullable(),
});

const sessionEndPayloadSchema = z.object({
  ...commonFields,
  hook_event_name: z.literal('SessionEnd'),
  reason: z.string().min(1),
});

const codexHookPayloadSchema = z.discriminatedUnion('hook_event_name', [
  sessionStartPayloadSchema,
  userPromptSubmitPayloadSchema,
  stopPayloadSchema,
  sessionEndPayloadSchema,
]);

export type CodexSessionStartSource = 'startup' | 'resume' | 'clear' | 'compact';

/** Normalized hook events; Codex hook names never leave the codec. */
export type CodexHookEvent =
  | {
      readonly kind: 'SESSION_STARTED' | 'SESSION_RESUMED' | 'SESSION_COMPACTED';
      readonly sessionId: string;
      readonly source: CodexSessionStartSource;
      readonly cwd: string;
    }
  | { readonly kind: 'SESSION_ENDED'; readonly sessionId: string; readonly reason: string }
  | {
      readonly kind: 'USER_PROMPT_SUBMITTED';
      readonly sessionId: string;
      readonly turnId: string;
      readonly prompt: string;
      readonly cwd: string;
    }
  | {
      readonly kind: 'ASSISTANT_STOP_OBSERVED';
      readonly sessionId: string;
      readonly turnId: string;
      readonly cwd: string;
      readonly stopHookActive: boolean;
      readonly lastAssistantMessage: string | null;
    };

export class CodexPayloadInvalid extends Error {
  readonly code = 'CODEX_PAYLOAD_INVALID';

  constructor(detail: string) {
    super(`Codex hook payload is invalid: ${detail}`);
    this.name = 'CodexPayloadInvalid';
  }
}

const LIFECYCLE_KIND = {
  startup: 'SESSION_STARTED',
  resume: 'SESSION_RESUMED',
  compact: 'SESSION_COMPACTED',
  // A cleared conversation starts fresh within the same native session.
  clear: 'SESSION_STARTED',
} as const;

export function parseCodexHookPayload(raw: string): CodexHookEvent {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new CodexPayloadInvalid('not JSON');
  }
  const result = codexHookPayloadSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new CodexPayloadInvalid(result.error.issues[0]?.message ?? 'schema mismatch');
  }
  const payload = result.data;
  switch (payload.hook_event_name) {
    case 'SessionStart':
      return {
        kind: LIFECYCLE_KIND[payload.source],
        sessionId: payload.session_id,
        source: payload.source,
        cwd: payload.cwd,
      };
    case 'SessionEnd':
      return { kind: 'SESSION_ENDED', sessionId: payload.session_id, reason: payload.reason };
    case 'UserPromptSubmit':
      return {
        kind: 'USER_PROMPT_SUBMITTED',
        sessionId: payload.session_id,
        turnId: payload.turn_id,
        prompt: payload.prompt,
        cwd: payload.cwd,
      };
    case 'Stop':
      return {
        kind: 'ASSISTANT_STOP_OBSERVED',
        sessionId: payload.session_id,
        turnId: payload.turn_id,
        cwd: payload.cwd,
        stopHookActive: payload.stop_hook_active,
        lastAssistantMessage: payload.last_assistant_message,
      };
  }
}
