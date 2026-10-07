import { openDatabase } from '../../dist/composition/database-platform-policy.js';
import { createSourceEvidencePersistenceComposition } from '../../dist/composition/source-evidence-persistence-composition.js';
import { SourceEvidence } from '../../dist/modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../../dist/support/read-models/read-model-store.js';

const [databasePath, action, folderId, parentFolderId] = process.argv.slice(2);
if (!databasePath || !folderId || !['update', 'delete', 'descendants', 'http-delete'].includes(action)) throw new Error('invalid folder child fixture input');
const database = openDatabase(databasePath, 1_000);
let errorCode = null;
let message = null;
let details = {};
try {
  const { repository } = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database));
  const sourceEvidence = new SourceEvidence(repository, { deletionBarrierFor: () => null });
  if (action === 'http-delete') {
    const { default: Fastify } = await import('fastify');
    const { registerSourcesRoutes } = await import('../../dist/adapters/loopback-http/sources-routes.js');
    const app = Fastify({ logger: false });
    try {
      registerSourcesRoutes({
        app,
        options: { sourceEvidence },
        requireWebSession: () => true,
        sendError: (reply, status, code) => reply.code(status).send({ error: { code } }),
      });
      await app.ready();
      process.send?.({ type: 'ready' });
      const response = await app.inject({ method: 'DELETE', url: `/api/v1/source-folders/${folderId}`, payload: { expectedFolderRevision: 1 } });
      const subsequentRead = await app.inject({ method: 'GET', url: '/api/v1/source-folders' });
      errorCode = response.json().error?.code ?? null;
      details = { statusCode: response.statusCode, subsequentReadStatusCode: subsequentRead.statusCode };
    } finally {
      await app.close();
    }
  } else {
    process.send?.({ type: 'ready' });
    if (action === 'descendants') details = { sourceIds: repository.sourceIdsInFolderTree(folderId) };
    else if (action === 'delete') sourceEvidence.deleteSourceFolder({ folderId, expectedFolderRevision: 1 });
    else sourceEvidence.updateSourceFolder({ folderId, parentFolderId: parentFolderId || null, displayName: 'Changed', expectedFolderRevision: 1 });
  }
} catch (error) {
  errorCode = error.code ?? error.name;
  message = error.message;
} finally {
  database.close();
}
await new Promise((resolve) => setImmediate(resolve));
process.send?.({ type: 'result', errorCode, message, ...details, eventLoopResumed: true }, () => process.disconnect?.());
