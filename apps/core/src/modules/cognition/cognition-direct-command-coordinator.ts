import { randomUUID } from 'node:crypto';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import {
  CognitionCommandInvalid,
  CognitionStateCorrupt,
  type CognitionSubmitRequestSchema,
  type CognitionTargetHint,
  normalizeStatementText,
} from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import { CognitionHeadConflict, isDirectCognitionCommand } from './cognition-orchestration-internals.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';

export class CognitionDirectCommandCoordinator {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly admission: CognitionAdmissionPolicy,
  ) {}

  private get repository() {
    return this.dependencies.repository;
  }

  captureDirectTargetHead(input: ReturnType<typeof CognitionSubmitRequestSchema.parse>): {
    readonly targetHint: CognitionTargetHint | null;
    readonly targetCognitionId: string | null;
  } {
    if (!isDirectCognitionCommand(input.kind) || input.targetHint?.kind !== 'COGNITION_ID') {
      return { targetHint: input.targetHint, targetCognitionId: null };
    }
    const head = this.dependencies.repository.getCurrentHead(input.targetHint.cognitionId);
    if (head === null || head.deleted || !this.admission.headVisible(head)) {
      return { targetHint: input.targetHint, targetCognitionId: null };
    }
    const targetHint = { ...input.targetHint, expectedRevisionId: input.targetHint.expectedRevisionId ?? head.revisionId };
    if (input.kind === 'CORRECT' && targetHint.expectedRevisionId === head.revisionId && this.repository.hasJudgmentStandardPayload(head.revisionId)) {
      throw new CognitionCommandInvalid('Structured judgment standards require the judgment-standard correction command');
    }
    return { targetHint, targetCognitionId: head.cognitionId };
  }

  /** Direct commands use the submitted head as their CAS boundary. */
  applyDirectCommandPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const command = this.admission.requireCommand(operation.operationId);
    if (!isDirectCognitionCommand(command.kind)) {
      throw new CognitionStateCorrupt();
    }
    const target = command.targetHint;
    if (target?.kind !== 'COGNITION_ID' || target.expectedRevisionId === undefined || command.targetCognitionId === null) {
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
        if (current === null || current.claimToken !== claimToken || (current.state !== 'received' && current.state !== 'waiting_for_evidence')) {
          return;
        }
        const head = this.repository.getCurrentHead(target.cognitionId);
        if (head === null || !head.isCurrentHead || head.deleted || !this.admission.headVisible(head)) {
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
        if (command.kind === 'CORRECT' && this.repository.hasJudgmentStandardPayload(head.revisionId)) {
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'needs_target',
            finalResult: 'NEEDS_TARGET',
            detailCode: 'JUDGMENT_STANDARD_CORRECTION_REQUIRED',
          });
          return;
        }
        const evidence = this.repository.listRevisionEvidenceRefs(head.revisionId);
        const basisSpanRefs = [] as Array<{
          evidenceSpanId: string;
          sourceRevisionId: string;
          ordinal: number;
        }>;
        const supportSpanRefs = [] as typeof basisSpanRefs;
        for (const evidenceRef of evidence) {
          const destination = evidenceRef.linkRole === 'BASIS' ? basisSpanRefs : supportSpanRefs;
          destination.push({
            evidenceSpanId: evidenceRef.evidenceSpanId,
            sourceRevisionId: evidenceRef.sourceRevisionId,
            ordinal: evidenceRef.ordinal,
          });
        }
        if (basisSpanRefs.length === 0) {
          throw new CognitionStateCorrupt();
        }

        let statement = head.statement;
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
        } else {
          nextLifecycle = 'WITHDRAWN';
        }

        const successorRevisionId = randomUUID();
        const now = Date.now();
        const retractsJudgmentStandard = command.kind === 'FORGET' && this.repository.hasJudgmentStandardPayload(head.revisionId);
        this.repository.insertRevisionSuccessor({
          revisionId: successorRevisionId,
          cognitionId: head.cognitionId,
          revisionNo: head.revisionNo + 1,
          statement,
          type: head.type,
          applicability: head.applicability,
          allowedInfluence: head.allowedInfluence,
          temporalValidity: head.temporalValidity,
          uncertainty: head.uncertainty,
          assertion: head.assertion,
          createdByOperationId: current.operationId,
          parentRevisionId: head.revisionId,
          parentRelation: command.kind === 'FORGET' ? 'RETRACTS' : 'REVISES',
          revisionLifecycle: command.kind === 'FORGET' ? 'RETRACTED' : 'ACTIVE',
          basisSpanRefs,
          supportSpanRefs,
          createdAtMs: now,
        });
        if (retractsJudgmentStandard && !this.repository.copyJudgmentStandardPayloadForRetraction(head.revisionId, successorRevisionId, now)) {
          throw new CognitionStateCorrupt();
        }
        if (!this.repository.compareAndSwapHead(head.cognitionId, target.expectedRevisionId, successorRevisionId, nextLifecycle)) {
          throw new CognitionHeadConflict();
        }
        let improvementRecorded = false;
        if (command.kind === 'CORRECT' && command.useForEvolution) {
          if (this.dependencies.onCorrectionCommitted === undefined) throw new CognitionStateCorrupt();
          improvementRecorded = this.dependencies.onCorrectionCommitted({
            commandId: command.commandId,
            text: command.commandText,
            cognitionId: head.cognitionId,
            previousRevisionId: head.revisionId,
            successorRevisionId,
          });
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
            command.kind === 'FORGET'
              ? 'COGNITION_WITHDRAWN'
              : command.useForEvolution && !improvementRecorded
                ? 'COGNITION_CORRECTED_IMPROVEMENT_PAUSED'
                : 'COGNITION_CORRECTED',
          cognitionId: head.cognitionId,
          resultRevisionId: successorRevisionId,
        });
        if (improvementRecorded) this.repository.redactEvolutionCorrectionText(command.commandId);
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
}
