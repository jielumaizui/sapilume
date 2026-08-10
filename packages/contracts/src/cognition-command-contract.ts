import { z } from 'zod';

export const CognitionCommandKindSchema = z.enum([
  'REMEMBER',
  'DISTILL',
  'CORRECT',
  'FORGET',
]);
export type CognitionCommandKind = z.infer<typeof CognitionCommandKindSchema>;

export const COGNITION_COMMAND_TEXT_MAX_CHARS = 2_000;
export const COGNITION_COMMAND_TARGET_REFS_MAX = 16;
export const COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS = 200;

export interface CognitionCommandIntentFacts {
  readonly operation: CognitionCommandKind;
  readonly evidenceRefs: readonly string[] | null;
  readonly exactQuote: string | null;
  readonly cognitionId: string | null;
}

/** The single semantic refinement shared by Domain, Browser and Connector DTOs. */
export function refineCognitionCommandIntent(
  command: CognitionCommandIntentFacts,
  context: z.RefinementCtx,
): void {
  if (command.evidenceRefs !== null && command.exactQuote !== null) {
    context.addIssue({
      code: 'custom',
      path: ['exactQuote'],
      message: 'a command carries at most one target hint',
    });
  }
  const direct =
    command.operation === 'CORRECT' ||
    command.operation === 'FORGET';
  if (direct && command.cognitionId === null) {
    context.addIssue({
      code: 'custom',
      path: ['cognitionId'],
      message: 'a direct cognition command requires a cognition id',
    });
  }
  if (direct && (command.evidenceRefs !== null || command.exactQuote !== null)) {
    context.addIssue({
      code: 'custom',
      path: ['evidenceRefs'],
      message: 'a direct cognition command cannot carry an evidence target',
    });
  }
  if (!direct && command.cognitionId !== null) {
    context.addIssue({
      code: 'custom',
      path: ['cognitionId'],
      message: 'an evidence command cannot target a cognition id',
    });
  }
}
