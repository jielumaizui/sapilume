const STORAGE_KEY = 'sapilume.cognition-command-resume.v1';

export interface ResumableCognitionCommand {
  readonly action: 'CORRECT' | 'FORGET';
  readonly commandText: string;
  readonly cognitionId: string;
  readonly expectedRevisionId: string;
  readonly idempotencyKey: string;
  readonly sessionId: string;
  readonly useForEvolution?: boolean;
}

type StoredCommands = Record<string, ResumableCognitionCommand>;
export type CognitionCommandResume =
  | { readonly kind: 'RESUME'; readonly command: ResumableCognitionCommand }
  | { readonly kind: 'RECONFIRM'; readonly command: ResumableCognitionCommand };

export function rememberCognitionCommand(command: ResumableCognitionCommand): void {
  const commands = readCommands();
  commands[command.cognitionId] = command;
  writeCommands(commands);
}

export function cognitionCommandResume(cognitionId: string, sessionId: string): CognitionCommandResume | null {
  const command = readCommands()[cognitionId];
  if (command === undefined) return null;
  return { kind: command.sessionId === sessionId ? 'RESUME' : 'RECONFIRM', command };
}

export function forgetCognitionCommand(cognitionId: string, idempotencyKey: string): void {
  const commands = readCommands();
  if (commands[cognitionId]?.idempotencyKey !== idempotencyKey) return;
  delete commands[cognitionId];
  writeCommands(commands);
}

function readCommands(): StoredCommands {
  if (typeof window === 'undefined') return {};
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, ResumableCognitionCommand] => {
        const command: unknown = entry[1];
        if (command === null || typeof command !== 'object') return false;
        const saved = command as Record<string, unknown>;
        return (
          (saved.action === 'CORRECT' || saved.action === 'FORGET') &&
          typeof saved.commandText === 'string' &&
          saved.cognitionId === entry[0] &&
          typeof saved.expectedRevisionId === 'string' &&
          typeof saved.idempotencyKey === 'string' &&
          typeof saved.sessionId === 'string' &&
          (saved.useForEvolution === undefined || typeof saved.useForEvolution === 'boolean')
        );
      }),
    );
  } catch {
    return {};
  }
}

function writeCommands(commands: StoredCommands): void {
  if (typeof window === 'undefined') return;
  try {
    if (Object.keys(commands).length === 0) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify(commands));
  } catch {
    // The live request remains valid; persistence availability is not business truth.
  }
}
