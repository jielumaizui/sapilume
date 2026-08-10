import { z } from 'zod';

export const CognitionCommandKindSchema = z.enum([
  'REMEMBER',
  'DISTILL',
  'CORRECT',
  'FORGET',
  'CHANGE_SCOPE',
]);
export type CognitionCommandKind = z.infer<typeof CognitionCommandKindSchema>;

export const CognitionCommandScopeSchema = z.enum(['PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL']);
export type CognitionCommandScope = z.infer<typeof CognitionCommandScopeSchema>;

export const COGNITION_COMMAND_TEXT_MAX_CHARS = 2_000;
export const COGNITION_COMMAND_TARGET_REFS_MAX = 16;
export const COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS = 200;

export interface CognitionCommandIntentFacts {
  readonly operation: CognitionCommandKind;
  readonly evidenceRefs: readonly string[] | null;
  readonly exactQuote: string | null;
  readonly cognitionId: string | null;
  readonly requestedScope: CognitionCommandScope | null;
  readonly scopeAgentRegistrationId: string | null;
  readonly browserUserGlobalConfirmed: boolean;
}

interface CognitionCommandRefinementOptions {
  readonly requireBrowserUserGlobalConfirmation?: boolean;
}

/** The single semantic refinement shared by Domain, Browser and Connector DTOs. */
export function refineCognitionCommandIntent(
  command: CognitionCommandIntentFacts,
  context: z.RefinementCtx,
  options: CognitionCommandRefinementOptions = {},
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
    command.operation === 'FORGET' ||
    command.operation === 'CHANGE_SCOPE';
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
  if (command.operation === 'CHANGE_SCOPE' && command.requestedScope === null) {
    context.addIssue({
      code: 'custom',
      path: ['requestedScope'],
      message: 'a scope change requires the requested effective scope',
    });
  }
  if (command.operation !== 'CHANGE_SCOPE' && command.requestedScope !== null) {
    context.addIssue({
      code: 'custom',
      path: ['requestedScope'],
      message: 'only a scope change carries an effective scope',
    });
  }
  if (command.operation !== 'CHANGE_SCOPE' && command.scopeAgentRegistrationId !== null) {
    context.addIssue({
      code: 'custom',
      path: ['scopeAgentRegistrationId'],
      message: 'only a scope change carries an agent registration',
    });
  }
  if (command.requestedScope === 'PROJECT_AGENT' && command.scopeAgentRegistrationId === null) {
    context.addIssue({
      code: 'custom',
      path: ['scopeAgentRegistrationId'],
      message: 'a project-agent scope requires an agent registration',
    });
  }
  if (
    command.requestedScope !== null &&
    command.requestedScope !== 'PROJECT_AGENT' &&
    command.scopeAgentRegistrationId !== null
  ) {
    context.addIssue({
      code: 'custom',
      path: ['scopeAgentRegistrationId'],
      message: 'only a project-agent scope carries an agent registration',
    });
  }
  if (command.browserUserGlobalConfirmed && command.requestedScope !== 'USER_GLOBAL') {
    context.addIssue({
      code: 'custom',
      path: ['scopeConfirmation'],
      message: 'only a user-global scope change may carry a browser scope confirmation',
    });
  }
  if (
    options.requireBrowserUserGlobalConfirmation === true &&
    command.requestedScope === 'USER_GLOBAL' &&
    !command.browserUserGlobalConfirmed
  ) {
    context.addIssue({
      code: 'custom',
      path: ['scopeConfirmation'],
      message: 'a browser user-global scope change requires explicit confirmation',
    });
  }
}
