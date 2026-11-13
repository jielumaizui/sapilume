import { createHash } from 'node:crypto';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  type AgentConnectorCapabilityRequest,
  type AgentConnectorCapabilityResponse,
} from '@sapilume/contracts/agent-connector-contract';
import { SqliteAgentCapabilityRequestStore } from '../adapters/sqlite/agent-capability-request-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { AgentSessionStore } from '../gateway/local-agent-gateway/gateway-ports.js';
import { renderAgentAnalysis } from '../modules/action/analysis-result.js';
import type { NativeCapabilityIdentity } from '../modules/agent-runtime/agent-capability-request.js';
import { AgentCapabilityRequests } from '../modules/agent-runtime/agent-capability-requests.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { CapabilityCommands } from './capability-commands.js';

/** Normalizes proven native identity and evidence before the shared application command. */
export class NativeCapabilityCommands {
  readonly requests: AgentCapabilityRequests;
  constructor(
    private readonly deps: {
      db: SqliteDatabase;
      commands: CapabilityCommands;
      sourceEvidence: SourceEvidence;
      userControl: UserControl;
      agentRuntime: AgentRuntime;
      dataLifecycle: DataLifecycle;
      sessions: AgentSessionStore;
    },
  ) {
    this.requests = new AgentCapabilityRequests({
      store: new SqliteAgentCapabilityRequestStore(deps.db),
      commands: deps.commands,
      sourceEvidence: deps.sourceEvidence,
      transact: (operation) => deps.db.transaction(operation),
      current: (identity, accepted) => this.current(identity, accepted),
    });
  }
  private identity(request: AgentConnectorCapabilityRequest, registrationId: string): NativeCapabilityIdentity {
    const run = this.deps.agentRuntime.findRun(request.runId);
    if (run === null || run.agentRegistrationId !== registrationId || run.connectorInstallationId !== request.connectorInstallationId)
      throw new Error('CAPABILITY_RUN_NOT_FOUND');
    const binding = this.deps.userControl.getActiveLocalAgentBinding(registrationId);
    if (binding === null) throw new Error('CAPABILITY_BINDING_STALE');
    const scope = this.scope({
      userId: this.deps.userControl.getState().userId,
      agentRegistrationId: registrationId,
      connectorInstallationId: request.connectorInstallationId,
      nativeSessionId: run.nativeSessionId,
      nativeTurnId: run.nativeTurnId,
    });
    const context = this.deps.dataLifecycle.checkEligibility({ useKind: 'CONTEXT_DELIVERY', userId: this.deps.userControl.getState().userId, scope });
    const capture = this.deps.dataLifecycle.checkEligibility({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: this.deps.userControl.getState().userId, scope });
    return {
      userId: this.deps.userControl.getState().userId,
      callerKey: `AGENT:${createHash('sha256')
        .update(canonicalJsonScj1([registrationId, request.connectorInstallationId]))
        .digest('hex')}`,
      agentRegistrationId: registrationId,
      connectorInstallationId: request.connectorInstallationId,
      nativeSessionId: run.nativeSessionId,
      nativeTurnId: run.nativeTurnId,
      runId: run.runId,
      sessionGeneration: run.agentSessionGeneration,
      restoreEpoch: run.restoreEpoch,
      bindingDigest: createHash('sha256')
        .update(canonicalJsonScj1([binding.bindingId, binding.secretHash, binding.observedPluginDefinitionDigest]))
        .digest('hex'),
      permissionGeneration: context.generation,
      captureGeneration: capture.generation,
      captureRequired: (request.tool === 'RUN' && request.problem.kind === 'FROM_CURRENT_USER_TURN') || request.tool === 'OBSERVATION',
      deletionGeneration: this.deps.dataLifecycle.ownerGenerations().deletionGeneration,
    };
  }
  private current(identity: NativeCapabilityIdentity, acceptedStep = false): string | null {
    const { agentRuntime, userControl, dataLifecycle, sessions, db } = this.deps;
    const run = agentRuntime.findRun(identity.runId);
    const epoch = db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
    if (epoch !== identity.restoreEpoch || run?.restoreEpoch !== epoch) return 'CAPABILITY_RESTORE_INVALIDATED';
    if (dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null) return 'CAPABILITY_RUN_DELETED';
    if (dataLifecycle.ownerGenerations().deletionGeneration !== identity.deletionGeneration) return 'CAPABILITY_DELETE_INVALIDATED';
    if (acceptedStep) return null;
    if (run.runStopResult !== null) return 'CAPABILITY_RUN_STOP_REQUESTED';
    if (run.state !== 'OPEN' || run.stopObservedAtMs !== null) return 'CAPABILITY_RUN_ENDED';
    const binding = userControl.getActiveLocalAgentBinding(identity.agentRegistrationId);
    if (
      binding === null ||
      createHash('sha256')
        .update(canonicalJsonScj1([binding.bindingId, binding.secretHash, binding.observedPluginDefinitionDigest]))
        .digest('hex') !== identity.bindingDigest
    )
      return 'CAPABILITY_BINDING_STALE';
    if (userControl.getAgentConnection(identity.agentRegistrationId)?.preference !== 'enabled') return 'CAPABILITY_AGENT_DISABLED';
    if (
      run.agentRegistrationId !== identity.agentRegistrationId ||
      run.connectorInstallationId !== identity.connectorInstallationId ||
      run.nativeSessionId !== identity.nativeSessionId ||
      run.nativeTurnId !== identity.nativeTurnId ||
      run.agentSessionGeneration !== identity.sessionGeneration
    )
      return 'CAPABILITY_NATIVE_IDENTITY_STALE';
    const captureScope = this.deps.sourceEvidence.connectorCapture.conversationScope(identity);
    if (!captureScope.available || (captureScope.sourceId !== null && dataLifecycle.deletionBarrierFor('source', captureScope.sourceId) !== null))
      return 'CAPABILITY_DELETE_INVALIDATED';
    const scope = exactDataUseScope({ agent: identity.agentRegistrationId, ...(captureScope.sourceId === null ? {} : { source: captureScope.sourceId }) });
    const context = dataLifecycle.checkEligibility({ useKind: 'CONTEXT_DELIVERY', userId: identity.userId, scope });
    const capture = dataLifecycle.checkEligibility({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: identity.userId, scope });
    if (
      !context.eligible ||
      context.generation !== identity.permissionGeneration ||
      (identity.captureRequired && (!capture.eligible || capture.generation !== identity.captureGeneration))
    )
      return 'CAPABILITY_PERMISSION_DENIED';
    if (run.observability !== 'OBSERVABLE') return 'CAPABILITY_NATIVE_REOBSERVATION_REQUIRED';
    const session = sessions.findOpen(identity.agentRegistrationId);
    if (
      session?.connectorInstallationId !== identity.connectorInstallationId ||
      session.generation !== identity.sessionGeneration ||
      !session.activeNativeSessionIds.includes(identity.nativeSessionId)
    )
      return 'CAPABILITY_SESSION_STALE';
    return null;
  }
  private scope(identity: Pick<NativeCapabilityIdentity, 'userId' | 'agentRegistrationId' | 'connectorInstallationId' | 'nativeSessionId' | 'nativeTurnId'>) {
    const captureScope = this.deps.sourceEvidence.connectorCapture.conversationScope(identity);
    if (!captureScope.available) throw new Error('CAPABILITY_DELETE_INVALIDATED');
    const { sourceId } = captureScope;
    if (sourceId !== null && this.deps.dataLifecycle.deletionBarrierFor('source', sourceId) !== null) throw new Error('CAPABILITY_DELETE_INVALIDATED');
    return exactDataUseScope({ agent: identity.agentRegistrationId, ...(sourceId === null ? {} : { source: sourceId }) });
  }
  exchange(request: AgentConnectorCapabilityRequest, registrationId: string): AgentConnectorCapabilityResponse {
    const base: AgentConnectorCapabilityResponse = {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'REJECTED',
      detailCode: null,
      requestId: null,
      executionId: null,
      problemId: null,
      revision: null,
      result: null,
      renderedText: null,
    };
    try {
      const identity = this.identity(request, registrationId);
      const invalid = this.current(identity);
      if (invalid !== null) return { ...base, detailCode: invalid };
      if (request.tool === 'RUN') {
        const admitted = this.requests.run(identity, request);
        if (admitted.executionId === null)
          return {
            ...base,
            outcome: admitted.state === 'WAITING_SOURCE' ? 'WAITING_SOURCE' : 'INVALIDATED',
            detailCode: admitted.reasonCode,
            requestId: request.requestId,
            revision: admitted.revision,
          };
        return this.status(identity.callerKey, admitted.executionId, 'ACCEPTED', request.requestId);
      }
      if (request.tool === 'OBSERVATION') return this.observe(identity, request);
      const pending = request.target.kind === 'REQUEST' ? this.requests.find(identity.callerKey, request.target.requestId) : null;
      const executionId = request.target.kind === 'EXECUTION' ? request.target.executionId : pending?.executionId;
      if (request.tool === 'CANCEL' && pending?.state === 'WAITING_SOURCE') {
        const cancelled = this.requests.cancel(identity.callerKey, pending.request.requestId, request.expectedRevision)!;
        return { ...base, outcome: 'INVALIDATED', detailCode: cancelled.reasonCode, requestId: pending.request.requestId, revision: cancelled.revision };
      }
      if (executionId === null || executionId === undefined)
        return pending === null
          ? { ...base, detailCode: 'CAPABILITY_REQUEST_NOT_FOUND' }
          : {
              ...base,
              outcome: pending.state === 'WAITING_SOURCE' ? 'WAITING_SOURCE' : 'INVALIDATED',
              detailCode: pending.reasonCode,
              requestId: pending.request.requestId,
              revision: pending.revision,
            };
      if (request.tool === 'CANCEL') this.deps.commands.cancelTask(identity.callerKey, executionId, request.expectedRevision);
      return this.status(identity.callerKey, executionId, request.tool === 'CANCEL' ? 'CANCELLED' : 'STATUS', pending?.request.requestId ?? null);
    } catch (error) {
      return { ...base, detailCode: error instanceof Error && /^[A-Z0-9_]{1,128}$/u.test(error.message) ? error.message : 'CAPABILITY_REQUEST_INVALID' };
    }
  }
  private observe(
    identity: NativeCapabilityIdentity,
    request: Extract<AgentConnectorCapabilityRequest, { tool: 'OBSERVATION' }>,
  ): AgentConnectorCapabilityResponse {
    const span = this.deps.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'EXPLICIT_COMMAND',
      evidenceSpanIds: [request.evidence.sourceRef.evidenceSpanId],
    }).spans[0];
    const ref = request.evidence.sourceRef;
    if (span?.sourceId !== ref.sourceId || span.sourceRevisionId !== ref.sourceRevisionId || !span.eligibleForCognition)
      throw new Error('CAPABILITY_OBSERVATION_SOURCE_UNAVAILABLE');
    const role = request.evidence.kind === 'USER_EVIDENCE_REF' ? 'USER' : request.evidence.kind === 'TOOL_OBSERVATION_REF' ? 'OBSERVATION' : 'AGENT_GENERATED';
    if (span.role !== role) throw new Error('CAPABILITY_OBSERVATION_ROLE_INVALID');
    if (
      role === 'USER' &&
      !this.deps.sourceEvidence.connectorCapture
        .nativeTurnEvidence({ ...identity, eventKind: 'USER_PROMPT_SUBMITTED' }, ref.evidenceSpanId)
        .some((item) => item.evidenceSpanId === ref.evidenceSpanId)
    )
      throw new Error('CAPABILITY_USER_TURN_MISMATCH');
    if (role === 'OBSERVATION') {
      if (!this.deps.sourceEvidence.connectorCapture.acceptedToolObservation(identity, ref)) throw new Error('CAPABILITY_TOOL_OBSERVATION_UNAVAILABLE');
    }
    if (
      role === 'AGENT_GENERATED' &&
      !this.deps.sourceEvidence.connectorCapture
        .nativeTurnEvidence({ ...identity, eventKind: 'ASSISTANT_STOP_OBSERVED' }, ref.evidenceSpanId)
        .some((item) => item.evidenceSpanId === ref.evidenceSpanId)
    )
      throw new Error('CAPABILITY_AGENT_REPORT_SOURCE_INVALID');
    this.requests.observe(identity, request, (replayed) => {
      const status = this.deps.commands.readStatus(identity.callerKey, request.executionId);
      if (status?.problemId !== request.problemId) throw new Error('CAPABILITY_OBSERVATION_TARGET_INVALID');
      if (status.state === 'SUCCEEDED') {
        if (
          status.output?.evidenceSpanId !== request.requestRef ||
          status.episodeId === null ||
          (!replayed && status.revision !== request.expectedExecutionRevision)
        )
          throw new Error('CAPABILITY_OBSERVATION_TARGET_INVALID');
        if (role === 'USER')
          this.deps.commands.reportOutcome(identity.callerKey, request.problemId, {
            requestId: request.requestId,
            executionId: request.executionId,
            episodeId: status.episodeId,
            expectedProblemRevision: request.expectedProblemRevision,
            answer: { kind: 'ACCEPTED_SOURCE', sourceRef: ref, role },
          });
        else if (!replayed && this.deps.commands.readProblem(request.problemId)?.revision !== request.expectedProblemRevision)
          throw new Error('CAPABILITY_OBSERVATION_TARGET_INVALID');
      } else {
        this.deps.commands.continueTask(
          identity.callerKey,
          request.executionId,
          {
            requestId: request.requestId,
            problemId: request.problemId,
            requestRef: request.requestRef,
            expectedExecutionRevision: request.expectedExecutionRevision,
            expectedProblemRevision: request.expectedProblemRevision,
            answer: { kind: 'ACCEPTED_SOURCE', sourceRef: ref, role },
          },
          { callerKey: identity.callerKey, requestId: request.requestId },
        );
      }
    });
    const response = this.status(identity.callerKey, request.executionId, 'OBSERVATION_ACCEPTED', request.requestId);
    return role === 'AGENT_GENERATED' ? { ...response, detailCode: 'UNVERIFIED_AGENT_REPORT' } : response;
  }
  private status(
    callerKey: string,
    executionId: string,
    outcome: AgentConnectorCapabilityResponse['outcome'],
    requestId: string | null,
  ): AgentConnectorCapabilityResponse {
    const status = this.deps.commands.readStatus(callerKey, executionId);
    if (status === null) throw new Error('CAPABILITY_EXECUTION_NOT_FOUND');
    const output =
      status.output === null
        ? null
        : {
            sourceRef: { sourceId: status.output.sourceId, sourceRevisionId: status.output.sourceRevisionId, evidenceSpanId: status.output.evidenceSpanId },
            role: 'AGENT_GENERATED' as const,
            text: canonicalJsonScj1(status.analysisResult),
          };
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome,
      detailCode: status.failureCode,
      requestId,
      executionId,
      problemId: status.problemId,
      revision: status.revision,
      result: {
        state: status.state,
        methodVersion: status.methodVersion,
        outcomeState: status.outcomeState,
        evidenceRefs: status.evidenceRefs,
        output,
        observation: status.observation === null ? null : { requestRef: status.observation.evidenceSpanId, text: status.observation.text },
      },
      renderedText:
        status.analysisResult !== null
          ? renderAgentAnalysis(status.analysisResult).text
          : status.failureCode === 'METHOD_NOT_APPLICABLE'
            ? 'The selected method does not apply to this input; no further method steps will run. Review its scope and the input.'
            : status.failureCode === 'METHOD_APPLICABILITY_UNKNOWN'
              ? 'It is currently unclear whether the selected method applies to this input; ' +
                'no further method steps will run. Review its conditions and evidence.'
              : status.state === 'ACCEPTED'
                ? 'Request accepted. Any selected method will be checked for applicability before execution.'
                : null,
    };
  }
}
