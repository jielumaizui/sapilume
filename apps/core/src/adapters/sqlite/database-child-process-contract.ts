export type DatabaseChildProcessOwner = 'BACKUP' | 'CHECKPOINT';

export interface WindowsDatabaseChildReceipt {
  readonly owner: DatabaseChildProcessOwner;
  readonly pid: number;
  readonly processIdentity: string;
}

/** One invocation's durable admission, completed before the helper may open SQLite. */
export type BeforeDatabaseChildOpen = (receipt: WindowsDatabaseChildReceipt) => undefined;

export function databaseChildControlFrame(owner: DatabaseChildProcessOwner, type: 'READY' | 'START') {
  return { schema: 'SQLITE_CHILD_CONTROL_V1', owner, type } as const;
}

export function isDatabaseChildControlFrame(message: unknown, owner: DatabaseChildProcessOwner, type: 'READY' | 'START'): boolean {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return false;
  const value = message as Record<string, unknown>;
  return (
    Object.keys(value).sort().join('\0') === 'owner\0schema\0type' &&
    value['schema'] === 'SQLITE_CHILD_CONTROL_V1' &&
    value['owner'] === owner &&
    value['type'] === type
  );
}
