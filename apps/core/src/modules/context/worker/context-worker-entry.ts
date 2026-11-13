import { openReadonlyDatabase } from '../../../composition/readonly-database-platform-policy.js';
import { CONTEXT_WORKER_IPC_MAX_BYTES, ContextWorkerRequestSchema, ipcBytes } from './context-worker-protocol.js';
import { recheckContextCandidateSelection, selectContextCandidatePair, selectContextCandidates } from './context-worker-selection.js';

const databasePath = process.argv[2];
if (databasePath === undefined || typeof process.send !== 'function') process.exit(64);
const db = openReadonlyDatabase(databasePath, 250);
let busy = false;

process.on('message', (message: unknown) => {
  if (busy || ipcBytes(message) > CONTEXT_WORKER_IPC_MAX_BYTES) process.exit(65);
  const parsed = ContextWorkerRequestSchema.safeParse(message);
  if (!parsed.success) process.exit(65);
  busy = true;
  try {
    const response =
      parsed.data.kind === 'SELECT'
        ? selectContextCandidates(db, parsed.data)
        : parsed.data.kind === 'SELECT_PAIR'
          ? selectContextCandidatePair(db, parsed.data)
          : recheckContextCandidateSelection(db, parsed.data);
    if (ipcBytes(response) > CONTEXT_WORKER_IPC_MAX_BYTES) process.exit(66);
    busy = false;
    process.send?.(response, (error) => {
      if (error !== null) process.exit(67);
    });
  } catch {
    process.exit(68);
  }
});

const close = (): void => {
  if (db.isOpen) db.close();
  process.exit(0);
};
process.once('SIGTERM', close);
process.once('disconnect', close);
