import { randomUUID } from 'node:crypto';
import {
  CognitionStateCorrupt,
  CognitionSubmitRequestSchema,
  normalizeStatementText,
  type CognitionTargetHint,
  type CognitionTargetSpanRef,
} from './cognition-contract.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import {
  CognitionHeadConflict,
  isDirectCognitionCommand,
} from './cognition-orchestration-internals.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';

export class CognitionDirectCommandCoordinator {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly admission: CognitionAdmissionPolicy,
    private readonly provenance: CognitionSourceProvenancePolicy,
  ) {}

  private get repository() {
    return this.dependencies.repository;
  }

  captureDirectTargetHead(
    input: ReturnType<typeof CognitionSubmitRequestSchema.parse>,
  ): CognitionTargetHint | null {
    if (
      !isDirectCognitionCommand(input.kind) ||
      input.projectId === null ||
      input.targetHint?.kind !== 'COGNITION_ID'
    ) {
      return input.targetHint;
    }
    const head = this.dependencies.repository.getCurrentHead(input.targetHint.cognitionId);
    if (head === null || !this.admission.headVisibleInProject(head, input.projectId)) {
      return { ...input.targetHint, expectedRevisionId: undefined };
    }
    return { ...input.targetHint, expectedRevisionId: head.revisionId };
  }

  /**
   * CORRECT, CHANGE_SCOPE and FORGET are Cognition-local state transitions:
   * they never call a model, never alter Source/Evidence and always create an
   * immutable successor. The expected head captured at submit is checked by
   * CAS at commit, deliberately without the semantic rebase used for model
   * reinforcement.
   */
  applyDirectCommandPhase(
    claimToken: string,
    operation: CognitionOperationRecord,
  ): void {
    const command = this.admission.requireCommand(operation.operationId);
    if (!isDirectCognitionCommand(command.kind)) {
      throw new CognitionStateCorrupt();
    }
    if (command.projectId === null) {
      this.admission.terminate(operation, claimToken, {
        state: 'needs_scope',
        finalResult: 'NEEDS_SCOPE',
        detailCode: 'PROJECT_UNRESOLVED',
      });
      return;
    }
    const projectId = command.projectId;
    const target = command.targetHint;
    if (target?.kind !== 'COGNITION_ID' || target.expectedRevisionId === undefined) {
      this.admission.terminate(operation, claimToken, {
        state: 'needs_target',
        finalResult: 'NEEDS_TARGET',
        detailCode: 'COGNITION_HEAD_UNRESOLVED',
      });
      return;
    }
    try {
      this.repository.transact(() => {
        const current = this.repository.getOperation(operation.operationId);
        if (
          current === null ||
          current.claimToken !== claimToken ||
          (current.state !== 'received' && current.state !== 'waiting_for_evidence')
        ) {
          return;
        }
        const head = this.repository.getCurrentHead(target.cognitionId);
        if (head !== null && this.dependencies.repository.isSourceChangeSuspended(head.cognitionId)) {
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'needs_target',
            finalResult: 'NEEDS_TARGET',
            detailCode: 'COGNITION_TARGET_SUSPENDED_SOURCE_CHANGE',
          });
          return;
        }
        if (
          head === null ||
          !head.isCurrentHead ||
          head.deleted ||
          !this.admission.headVisibleInProject(head, projectId)
        ) {
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'needs_target',
            finalResult: 'NEEDS_TARGET',
            detailCode: 'COGNITION_TARGET_UNAVAILABLE',
          });
          return;
        }
        if (head.revisionId !== target.expectedRevisionId) {
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'conflict',
            finalResult: 'CONFLICT_RETRY_REQUIRED',
            detailCode: 'COGNITION_HEAD_MOVED',
          });
          return;
        }
        if (head.lifecycle === 'WITHDRAWN') {
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: command.kind === 'FORGET' ? 'completed' : 'needs_target',
            finalResult: command.kind === 'FORGET' ? 'NO_CHANGE' : 'NEEDS_TARGET',
            detailCode:
              command.kind === 'FORGET'
                ? 'COGNITION_ALREADY_WITHDRAWN'
                : 'COGNITION_TARGET_WITHDRAWN',
            cognitionId: command.kind === 'FORGET' ? head.cognitionId : null,
          });
          return;
        }
        const evidence = this.repository.listRevisionEvidenceRefs(head.revisionId);
        const resolvedRefs = this.provenance.resolve(head.scopeProjectId, evidence);
        if (
          resolvedRefs.length !== evidence.length ||
          this.provenance.barrierTripped(resolvedRefs, current.observedDeletionGeneration)
        ) {
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'discarded_deleted_generation',
            finalResult: 'REFUSED',
            detailCode: 'DISCARDED_DELETED_GENERATION',
          });
          return;
        }
        const resolvedBySpan = new Map(
          resolvedRefs.map((ref) => [ref.evidenceSpanId, ref] as const),
        );
        const basisSpanRefs: Array<CognitionTargetSpanRef & { ordinal: number }> = [];
        const supportSpanRefs: Array<CognitionTargetSpanRef & { ordinal: number }> = [];
        for (const evidenceRef of evidence) {
          const resolved = resolvedBySpan.get(evidenceRef.evidenceSpanId);
          if (resolved === undefined) {
            throw new CognitionStateCorrupt();
          }
          const destination =
            evidenceRef.linkRole === 'BASIS' ? basisSpanRefs : supportSpanRefs;
          destination.push({ ...resolved, ordinal: evidenceRef.ordinal });
        }
        if (basisSpanRefs.length === 0) {
          throw new CognitionStateCorrupt();
        }

        let statement = head.statement;
        let effectiveScope = head.effectiveScope;
        let scopeAgentRegistrationId = head.scopeAgentRegistrationId;
        let scopeAuthorization = head.scopeAuthorization;
        let nextLifecycle: 'ACTIVE' | 'WITHDRAWN' = 'ACTIVE';
        if (command.kind === 'CORRECT') {
          statement = normalizeStatementText(command.commandText);
          if (statement === normalizeStatementText(head.statement)) {
            this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
              state: 'completed',
              finalResult: 'NO_CHANGE',
              detailCode: 'CORRECTION_MATCHES_CURRENT_HEAD',
              cognitionId: head.cognitionId,
            });
            return;
          }
        } else if (command.kind === 'CHANGE_SCOPE') {
          if (target.requestedScope === undefined) {
            throw new CognitionStateCorrupt();
          }
          const authorizer = this.dependencies.scopeAuthorization;
          if (authorizer === undefined) {
            this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
              state: 'needs_scope',
              finalResult: 'NEEDS_SCOPE',
              detailCode: 'SCOPE_AUTHORIZATION_UNAVAILABLE',
            });
            return;
          }
          try {
            const authorized = authorizer.authorizeCognitionScopeChange({
              projectId,
              requestedScope: target.requestedScope,
              scopeAgentRegistrationId: target.scopeAgentRegistrationId ?? null,
              commandChannel: command.channel,
              commandText: command.commandText,
              commandId: command.commandId,
              authorizationBasis:
                target.scopeAuthorizationBasis === 'BROWSER_SCOPE_DIALOG'
                  ? 'BROWSER_SCOPE_DIALOG'
                  : 'COMMAND_TEXT',
            });
            effectiveScope = authorized.effectiveScope;
            scopeAgentRegistrationId = authorized.scopeAgentRegistrationId;
            scopeAuthorization = authorized.authorizationBasis === null || authorized.authorizationCommandId === null
              ? null
              : { kind: authorized.authorizationBasis, commandId: authorized.authorizationCommandId };
          } catch {
            this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
              state: 'needs_scope',
              finalResult: 'NEEDS_SCOPE',
              detailCode: 'SCOPE_TARGET_UNAUTHORIZED',
            });
            return;
          }
          if (
            effectiveScope === head.effectiveScope &&
            scopeAgentRegistrationId === head.scopeAgentRegistrationId
          ) {
            this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
              state: 'completed',
              finalResult: 'NO_CHANGE',
              detailCode: 'SCOPE_MATCHES_CURRENT_HEAD',
              cognitionId: head.cognitionId,
            });
            return;
          }
        } else {
          nextLifecycle = 'WITHDRAWN';
        }

        const successorRevisionId = randomUUID();
        const now = Date.now();
        this.repository.insertRevisionSuccessor({
          revisionId: successorRevisionId,
          cognitionId: head.cognitionId,
          revisionNo: head.revisionNo + 1,
          statement,
          type: head.type,
          effectiveScope,
          scopeProjectId: head.scopeProjectId,
          scopeAgentRegistrationId,
          scopeAuthorization: effectiveScope === 'USER_GLOBAL' ? scopeAuthorization : null,
          allowedInfluence: head.allowedInfluence,
          temporalValidity: head.temporalValidity,
          uncertainty: head.uncertainty,
          assertion: head.assertion,
          createdByOperationId: current.operationId,
          parentRevisionId: head.revisionId,
          parentRelation: 'SUPERSEDES',
          basisSpanRefs,
          supportSpanRefs,
          createdAtMs: now,
        });
        if (
          !this.repository.compareAndSwapHead(
            head.cognitionId,
            target.expectedRevisionId,
            successorRevisionId,
            nextLifecycle,
          )
        ) {
          throw new CognitionHeadConflict();
        }
        this.dependencies.lexicalReceipts.recordProjectionWork({
          revisionId: successorRevisionId,
          cognitionId: head.cognitionId,
          supersedesRevisionId: head.revisionId,
          createdAtMs: now,
        });
        this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'completed',
          finalResult: 'SAVED',
          detailCode:
            command.kind === 'CORRECT'
              ? 'COGNITION_CORRECTED'
              : command.kind === 'CHANGE_SCOPE'
                ? 'COGNITION_SCOPE_CHANGED'
                : 'COGNITION_WITHDRAWN',
          cognitionId: head.cognitionId,
          resultRevisionId: successorRevisionId,
        });
      });
    } catch (error) {
      if (error instanceof CognitionHeadConflict) {
        this.admission.terminate(operation, claimToken, {
          state: 'conflict',
          finalResult: 'CONFLICT_RETRY_REQUIRED',
          detailCode: 'COGNITION_HEAD_MOVED',
        });
        return;
      }
      throw error;
    }
  }

  /** The content-free status projection of one command + its operation. */
}
