import { afterEach, expect, it } from 'vitest';
import { postRemoteModelJson } from '../../adapters/remote-model/remote-model-transport.js';
import { freezeModelDestination } from '../user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { createGlobalCognitionTestHarness } from '../../test-support/global-cognition-test-support.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import { cognitionModelAttemptObserver } from './cognition-model-attempt-facts.js';
import { cognitionModelCallRecord } from './cognition-model-call-record.js';
import { cognitionModelPermissionScope } from './cognition-model-permission.js';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SourceEvidence } from '../source-evidence/source-evidence.js';

const harness = createGlobalCognitionTestHarness();
afterEach(harness.cleanup);

it('records actual HTTP sends, partial reported usage and a crash orphan without replaying it', async () => {
  const { database, repository } = harness.setup();
  const sourcePersistence = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database), process.platform);
  const endpointUrl = 'https://models.example.test/v1/chat/completions';
  const destination = freezeModelDestination(endpointUrl)!;
  const model = {
    adapter: {
      interpret: async () => {
        throw new Error('unused');
      },
    },
    profileId: 'llm-1',
    profileGeneration: 1,
    destinationFingerprint: modelDestinationFingerprint(destination),
    capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
    timeoutMs: 30_000,
  };
  const scope = cognitionModelPermissionScope(model);
  repository.insertOperation({
    operationId: 'operation-attempts',
    triggerId: 'trigger-1',
    operationKind: 'INTERPRETATION',
    state: 'interpreting',
    inputDigest: 'synthetic-input',
    permissionSnapshot: {
      contractVersion: 2,
      permissionId: 'grant-1',
      permissionGeneration: 1,
      permissionScope: scope,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      providerId: model.profileId,
      profileGeneration: 1,
      processingLocation: 'REMOTE',
      destinationFingerprint: model.destinationFingerprint,
      capabilityFingerprint: model.capabilityFingerprint,
    },
    interpretationRounds: 1,
    retryCount: 0,
    nextRunAtMs: null,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: 'claim-1',
    claimedAtMs: 1,
    leaseUntilMs: Date.now() + 30_000,
    resultRevisionId: null,
    failureCode: null,
    createdAtMs: 1,
    updatedAtMs: 1,
    terminalAtMs: null,
  });
  const dependencies = {
    repository,
    sourceEvidence: new SourceEvidence(sourcePersistence.repository, { deletionBarrierFor: () => null }),
    modelResolver: async () => model,
    policy: { snapshot: () => null, frozen: () => null, prepared: () => undefined },
    dataLifecycle: {
      checkEligibility: (request: { userId: string; scope: typeof scope }) => ({
        eligible: true,
        generation: 1,
        matchedGrants: [
          {
            permissionId: 'grant-1',
            useKind: 'MODEL_PROCESSING' as const,
            userId: request.userId,
            scope: request.scope,
            state: 'granted' as const,
            generation: 1,
            retentionPolicy: 'KEEP_UNTIL_USER_DELETES' as const,
            createdAtMs: 1,
            updatedAtMs: 1,
          },
        ],
      }),
      deletionBarrierFor: () => null,
    },
    userId: () => 'user-1',
  } satisfies Pick<CognitionDependencies, 'repository' | 'modelResolver' | 'dataLifecycle' | 'userId' | 'policy' | 'sourceEvidence'>;
  const operation = repository.getOperation('operation-attempts')!;
  const observer = cognitionModelAttemptObserver(dependencies, operation, model, 'call-1', 1);
  let sends = 0;
  const config = {
    endpointUrl,
    destination,
    credentialSecret: null,
    transport: async () => {
      sends += 1;
      return sends === 1
        ? new Response('', { status: 503 })
        : new Response(JSON.stringify({ model: 'synthetic-model', usage: { prompt_tokens: 13, completion_tokens: 2 } }), { status: 200 });
    },
  };
  await expect(
    postRemoteModelJson(
      config,
      { input: 'synthetic' },
      {
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 5_000,
        attempt: observer,
      },
      null,
    ),
  ).rejects.toMatchObject({ code: 'MODEL_HTTP_TRANSIENT' });
  await postRemoteModelJson(
    config,
    { input: 'synthetic' },
    {
      signal: new AbortController().signal,
      deadlineMs: Date.now() + 5_000,
      attempt: observer,
    },
    null,
  );
  expect(sends).toBe(2);
  expect(repository.modelAttemptSummary('call-1')).toEqual({ attempts: 2, inputTokens: 13, outputTokens: 2, completeness: 'PARTIAL' });
  expect(database.all(`SELECT ordinal, state, response_model_id, input_tokens, output_tokens FROM cg_model_attempt_facts ORDER BY ordinal`)).toEqual([
    { ordinal: 1, state: 'FAILED', response_model_id: null, input_tokens: null, output_tokens: null },
    { ordinal: 2, state: 'COMPLETED', response_model_id: 'synthetic-model', input_tokens: 13, output_tokens: 2 },
  ]);
  repository.insertModelCall(
    cognitionModelCallRecord({
      modelCallId: 'call-1',
      operationId: operation.operationId,
      roundNo: 1,
      latencyMs: 10,
      profileId: model.profileId,
      profileGeneration: 1,
      attemptSummary: repository.modelAttemptSummary('call-1'),
      outcome: { httpAttempts: 2, repairUsed: 0, status: 'SUCCEEDED', errorCode: null },
      createdAtMs: Date.now(),
    }),
  );
  expect(database.get(`SELECT input_token_count, output_token_count, usage_completeness FROM cg_model_calls WHERE model_call_id = 'call-1'`)).toEqual({
    input_token_count: 13,
    output_token_count: 2,
    usage_completeness: 'PARTIAL',
  });
  expect(repository.hasUnsettledModelRound(operation.operationId)).toBe(false);

  expect(repository.transitionOperation(operation.operationId, 'claim-1', { state: 'interpreting', interpretationRounds: 2 })).toBe(true);
  const orphan = cognitionModelAttemptObserver(dependencies, repository.getOperation(operation.operationId)!, model, 'call-2', 2);
  await orphan.beforeSend();
  expect(repository.recoverExpiredClaims(Date.now() + 60_000, 'LEASE_EXPIRED')).toBe(2);
  expect(database.get(`SELECT state, error_code FROM cg_model_attempt_facts WHERE model_call_id = 'call-2'`)).toEqual({
    state: 'UNKNOWN',
    error_code: 'MODEL_ATTEMPT_UNSETTLED',
  });
  expect(repository.hasUnsettledModelRound(operation.operationId)).toBe(true);
  expect(JSON.stringify(database.all(`SELECT * FROM cg_model_attempt_facts`))).not.toContain('synthetic-input');
});
