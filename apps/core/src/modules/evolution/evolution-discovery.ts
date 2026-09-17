import { createHash, randomUUID } from 'node:crypto';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { ContextSelectionPolicy } from '../context/context-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest, contextQaDigest, type BehaviorPolicyBundle } from './behavior-policy.js';
import type { EvolutionProgramme, FrozenContextEvaluationUnit, EvolutionDependency, EvolutionRepository } from './evolution-persistence-contract.js';
import { SIGNAL_RETENTION_MS, EvolutionCommandConflict, EvolutionInputUnavailable } from './evolution-comparison.js';
import { EvolutionCognitionDiscovery } from './evolution-cognition-discovery.js';

export const SCAN_PAGE_LIMIT = 100;
const SIGNAL_LIMIT = 1_000;

export class EvolutionDiscovery extends EvolutionCognitionDiscovery {
  createCognitionRetryEvaluation(input: {
    readonly commandId: string;
    readonly expectedCommandGeneration: number;
    readonly expectedBaselineRevision: number;
  }): { readonly evaluationId: string; readonly state: string; readonly workId: null } {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ ...input, component: 'COGNITION_RETRY_BUDGET_V1' }))
      .digest('hex');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (
          programme === null ||
          receipt.programmeId !== programme.programmeId ||
          receipt.kind !== 'EVALUATION_CREATE' ||
          receipt.fingerprint !== fingerprint ||
          receipt.resultRef === null
        )
          throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { evaluationId: string; state: string; workId: null };
      }
      if (programme === null || !programme.enabled || programme.commandGeneration !== input.expectedCommandGeneration) throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId);
      if (policy.revision !== input.expectedBaselineRevision) throw new EvolutionCommandConflict();
      const nowMs = Date.now();
      if (this.scanFeedback(nowMs, false).state !== 'SCANNED') throw new EvolutionInputUnavailable();
      const evaluationId = this.maybeFreezeCognitionRetryEvaluation(programme, nowMs);
      if (evaluationId === null) throw new EvolutionInputUnavailable();
      const result = { evaluationId, state: 'PASS', workId: null } as const;
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'EVALUATION_CREATE',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs,
      });
      return result;
    });
  }

  createCognitionGuidanceEvaluation(input: {
    readonly commandId: string;
    readonly expectedCommandGeneration: number;
    readonly expectedBaselineRevision: number;
  }): { readonly evaluationId: string; readonly state: string; readonly workId: string } {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ ...input, component: 'COGNITION_GUIDANCE_V1' }))
      .digest('hex');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (
          programme === null ||
          receipt.programmeId !== programme.programmeId ||
          receipt.kind !== 'EVALUATION_CREATE' ||
          receipt.fingerprint !== fingerprint ||
          receipt.resultRef === null
        )
          throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { evaluationId: string; state: string; workId: string };
      }
      if (programme === null || !programme.enabled || programme.commandGeneration !== input.expectedCommandGeneration) throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId);
      if (policy.revision !== input.expectedBaselineRevision) throw new EvolutionCommandConflict();
      const nowMs = Date.now();
      if (this.scanFeedback(nowMs, false).state !== 'SCANNED') throw new EvolutionInputUnavailable();
      const evaluationId = this.maybeFreezeCognitionGuidanceEvaluation(programme, nowMs);
      if (evaluationId === null) throw new EvolutionInputUnavailable();
      const result = { evaluationId, state: 'PROPOSING', workId: `proposal:${evaluationId}` };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'EVALUATION_CREATE',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs,
      });
      return result;
    });
  }

  createContextEvaluation(
    input: {
      readonly commandId: string;
      readonly expectedCommandGeneration: number;
      readonly expectedBaselineRevision: number;
      readonly inputScope:
        | { readonly kind: 'DISCOVERED' }
        | { readonly kind: 'CONTROLLED_NEW'; readonly sourceId: string; readonly sourceRevisionId: string; readonly evidenceSpanId: string };
    } & (
      | { readonly intent: 'NEW_CANDIDATE'; readonly component: 'CONTEXT_SELECTION_V1' }
      | { readonly intent: 'RENEW_ACTIVE'; readonly candidateId: string; readonly inputScope: { readonly kind: 'DISCOVERED' } }
    ),
  ): { readonly evaluationId: string; readonly state: string; readonly workId: string | null } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (
          programme === null ||
          receipt.programmeId !== programme.programmeId ||
          receipt.kind !== 'EVALUATION_CREATE' ||
          receipt.fingerprint !== fingerprint ||
          receipt.resultRef === null
        )
          throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { evaluationId: string; state: string; workId: string | null };
      }
      if (programme === null || !programme.enabled || programme.commandGeneration !== input.expectedCommandGeneration) throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId);
      if (policy.revision !== input.expectedBaselineRevision) throw new EvolutionCommandConflict();
      const nowMs = Date.now();
      if (this.scanFeedback(nowMs, false).state !== 'SCANNED') throw new EvolutionInputUnavailable();
      const evaluationId = this.maybeFreezeContextEvaluation(programme, nowMs, input);
      if (evaluationId === null) throw new EvolutionInputUnavailable();
      const state = this.repository.evaluationState(this.userId, evaluationId);
      if (state === null) throw new Error('EVOLUTION_EVALUATION_MISSING');
      const result = { evaluationId, state, workId: state === 'QUEUED' ? `evaluation:${evaluationId}` : null };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'EVALUATION_CREATE',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs: Date.now(),
      });
      return result;
    });
  }

  configure(input: { readonly commandId: string; readonly expectedRevision: number; readonly enabled: boolean; readonly remoteAttemptBudget: number }): number {
    if (
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 0 ||
      !Number.isSafeInteger(input.remoteAttemptBudget) ||
      input.remoteAttemptBudget < 0 ||
      input.remoteAttemptBudget > 20 ||
      input.commandId.length === 0 ||
      (!input.enabled && input.remoteAttemptBudget !== 0)
    )
      throw new EvolutionCommandConflict();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          expectedRevision: input.expectedRevision,
          enabled: input.enabled,
          remoteAttemptBudget: input.remoteAttemptBudget,
        }),
      )
      .digest('hex');
    return this.repository.transact(() => {
      const replay = this.repository.commandReceipt(input.commandId);
      if (replay !== null) {
        if (
          replay.kind !== 'CONFIGURE' ||
          replay.fingerprint !== fingerprint ||
          replay.programmeId !== this.repository.findProgramme(this.userId)?.programmeId
        ) {
          throw new EvolutionCommandConflict();
        }
        return Number(replay.resultRef);
      }
      const existingProgramme = this.repository.findProgramme(this.userId);
      const safetyReplay = existingProgramme === null ? null : this.repository.safetyReceipt(existingProgramme.programmeId, input.commandId);
      if (safetyReplay !== null) {
        if (input.enabled || safetyReplay.fingerprint !== fingerprint) throw new EvolutionCommandConflict();
        return safetyReplay.revision;
      }
      const nowMs = Date.now();
      const programme = existingProgramme ?? this.repository.createProgramme(this.userId, randomUUID(), nowMs);
      if (programme.revision !== input.expectedRevision) throw new EvolutionCommandConflict();
      this.configurationCatalog.configureEvolution({ enabled: input.enabled, remoteAttemptBudget: input.remoteAttemptBudget });
      const revision = this.repository.configureProgramme({
        programmeId: programme.programmeId,
        expectedRevision: input.expectedRevision,
        enabled: input.enabled,
        safetyCommandId: input.enabled ? null : input.commandId,
        safetyFingerprint: input.enabled ? null : fingerprint,
        nowMs,
      });
      if (input.enabled) {
        this.repository.recordCommand({
          commandId: input.commandId,
          programmeId: programme.programmeId,
          kind: 'CONFIGURE',
          fingerprint,
          resultRef: String(revision),
          nowMs,
        });
      }
      return revision;
    });
  }

  scanFeedback(
    nowMs: number,
    freezeEvaluation = true,
  ): {
    readonly scanned: number;
    readonly inserted: number;
    readonly cursor: number;
    readonly state: 'DISABLED' | 'PERMISSION_REQUIRED' | 'SCANNED' | 'SIGNAL_LIMIT' | 'CAPACITY_CLEANUP' | 'CAPACITY_BLOCKED';
  } {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('EVOLUTION_SCAN_TIME_INVALID');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null || !programme.enabled) return { scanned: 0, inserted: 0, cursor: programme?.scanSeSeq ?? 0, state: 'DISABLED' };
      this.repository.expireBehaviorEvaluations(programme.programmeId, nowMs);
      this.suspendChangedCognitionPolicy(programme.programmeId, nowMs);
      this.observeCognitionRetryLoss(programme.programmeId, nowMs);
      this.observeCognitionRetryShadow(programme.programmeId);
      this.observeCognitionGuidanceShadow(programme.programmeId);
      this.repository.settleDueContextObservations(programme.programmeId, nowMs);
      this.repository.settleDueCognitionObservations(programme.programmeId, nowMs);
      const grants = this.dataLifecycle
        .listCurrentGrantedGrants('EVOLUTION_ANALYSIS', this.userId)
        .filter((grant) => grant.scope.operation.mode === 'EXACT' && grant.scope.operation.value === programme.programmeId);
      const grantDigest = createHash('sha256')
        .update(
          JSON.stringify(grants.map((grant) => [grant.permissionId, grant.generation]).sort((left, right) => String(left[0]).localeCompare(String(right[0])))),
        )
        .digest('hex');
      if (grants.length === 0) {
        if (programme.scanGrantDigest !== grantDigest) this.prepareScan(programme, grantDigest);
        return { scanned: 0, inserted: 0, cursor: programme.scanGrantDigest === grantDigest ? programme.scanSeSeq : 0, state: 'PERMISSION_REQUIRED' };
      }
      const cursor = this.prepareScan(programme, grantDigest);
      const facts = this.sourceEvidence.readEvolutionFeedbackHeaders(cursor, SCAN_PAGE_LIMIT);
      let scanned = 0;
      let inserted = 0;
      let nextCursor = cursor;
      this.repository.deleteExpiredSignals(programme.programmeId, nowMs, SCAN_PAGE_LIMIT);
      let signalCount = this.repository.countSignals(programme.programmeId);
      for (const fact of facts) {
        const previousCursor = nextCursor;
        scanned += 1;
        nextCursor = fact.acceptedSeq;
        if (fact.typedKind === 'COGNITION_CORRECTION_V1' && fact.createdAtMs + SIGNAL_RETENTION_MS > nowMs) {
          const correction = this.cognition?.readEvolutionCorrectionIdentity(fact.commandId);
          if (
            correction === null ||
            correction === undefined ||
            !this.sourceEvidence.isSourceRevisionAvailable(fact.sourceId, fact.sourceRevisionId) ||
            !this.dataLifecycle.checkEligibility({
              useKind: 'EVOLUTION_ANALYSIS',
              userId: this.userId,
              scope: exactDataUseScope({ operation: programme.programmeId, source: fact.sourceId }),
            }).eligible
          )
            continue;
          if (signalCount >= SIGNAL_LIMIT && this.repository.countSignalsForFeedback(programme.programmeId, fact.commandId) === 0) {
            this.repository.advanceScan(programme.programmeId, previousCursor, nowMs);
            return { scanned: scanned - 1, inserted, cursor: previousCursor, state: 'SIGNAL_LIMIT' };
          }
          if (
            this.repository.insertSignal({
              programmeId: programme.programmeId,
              sourceId: fact.sourceId,
              sourceRef: fact.commandId,
              sourceVersion: fact.sourceRevisionId,
              kind: 'COGNITION_CORRECTION',
              feedbackId: fact.commandId,
              observedAtMs: fact.createdAtMs,
              receivedAtMs: nowMs,
              expiresAtMs: fact.createdAtMs + SIGNAL_RETENTION_MS,
            })
          ) {
            inserted += 1;
            signalCount += 1;
          }
          if (correction.policyEvaluationId !== null && correction.policyCandidateId !== null) {
            const reasonCode = this.repository.observeCognitionCorrection({
              evaluationId: correction.policyEvaluationId,
              candidateId: correction.policyCandidateId,
              operationId: correction.originalOperationId,
              feedbackRef: fact.sourceRevisionId,
              nowMs,
            });
            if (reasonCode !== null) this.rollbackAfterRegression(programme.programmeId, correction.policyEvaluationId, reasonCode);
          }
          continue;
        }
        if (fact.typedKind !== 'TASK_OUTCOME_V1' || fact.createdAtMs + SIGNAL_RETENTION_MS <= nowMs) continue;
        const links = this.agentRuntime.feedback.findLinks(fact.commandId);
        if (
          links.length < 1 ||
          links.length > 20 ||
          links.some(
            (link) => link.sourceId !== fact.sourceId || link.sourceRevisionId !== fact.sourceRevisionId || link.evidenceSpanId !== fact.evidenceSpanId,
          )
        )
          continue;
        const runs = links.map((link) => this.agentRuntime.findRun(link.runId));
        if (runs.some((run) => run === null || run.nativeSessionId.length === 0)) continue;
        const exactRuns = runs.filter((run): run is NonNullable<typeof run> => run !== null);
        if (
          !exactRuns.every(
            (run) =>
              this.dataLifecycle.checkEligibility({
                useKind: 'EVOLUTION_ANALYSIS',
                userId: this.userId,
                scope: exactDataUseScope({ operation: programme.programmeId, source: fact.sourceId, agent: run.agentRegistrationId }),
              }).eligible,
          )
        )
          continue;
        const feedback = this.sourceEvidence.readEvolutionFeedback(fact.commandId);
        if (feedback === null || feedback.runIds.length !== links.length || feedback.runIds.some((runId) => !links.some((link) => link.runId === runId)))
          continue;
        const reasons = feedback.reasonCodes.filter(
          (reason) => reason === 'MISSING_CONTEXT' || reason === 'IRRELEVANT_CONTEXT' || reason === 'TOO_LONG' || reason === 'TOO_SLOW',
        );
        const oldSignals = this.repository.countSignalsForFeedback(programme.programmeId, feedback.feedbackId);
        if (signalCount - oldSignals + reasons.length > SIGNAL_LIMIT) {
          this.repository.advanceScan(programme.programmeId, previousCursor, nowMs);
          return { scanned: scanned - 1, inserted, cursor: previousCursor, state: 'SIGNAL_LIMIT' };
        }
        signalCount -= this.repository.deleteSignalsForFeedback(programme.programmeId, feedback.feedbackId);
        if (reasons.length === 0) continue;
        for (const reason of reasons) {
          const created = this.repository.insertSignal({
            programmeId: programme.programmeId,
            sourceId: fact.sourceId,
            sourceRef: fact.commandId,
            sourceVersion: fact.sourceRevisionId,
            kind: reason,
            feedbackId: feedback.feedbackId,
            observedAtMs: fact.createdAtMs,
            receivedAtMs: nowMs,
            expiresAtMs: fact.createdAtMs + SIGNAL_RETENTION_MS,
          });
          if (created) {
            inserted += 1;
            signalCount += 1;
          }
        }
      }
      this.repository.advanceScan(programme.programmeId, nextCursor, nowMs);
      const capacity = this.repository.reclaimEvaluationHistoryQuantum(100);
      if (capacity !== 'SPACE') {
        this.repository.setScanError(programme.programmeId, capacity === 'BLOCKED' ? 'EVOLUTION_EVALUATION_CAPACITY' : null);
        return { scanned, inserted, cursor: nextCursor, state: capacity === 'BLOCKED' ? 'CAPACITY_BLOCKED' : 'CAPACITY_CLEANUP' };
      }
      this.repository.setScanError(programme.programmeId, null);
      if (freezeEvaluation) {
        const active = this.repository.activeBehaviorPolicy(this.userId, nowMs);
        if (active !== null && active.validUntilMs - nowMs <= 7 * 86_400_000) this.maybeFreezeContextEvaluation(programme, nowMs);
        else if (this.maybeFreezeCognitionGuidanceEvaluation(programme, nowMs) === null && this.maybeFreezeCognitionRetryEvaluation(programme, nowMs) === null)
          this.maybeFreezeContextEvaluation(programme, nowMs);
      }
      return { scanned, inserted, cursor: nextCursor, state: 'SCANNED' };
    });
  }

  private maybeFreezeContextEvaluation(
    programme: EvolutionProgramme,
    nowMs: number,
    requested?: {
      readonly intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE';
      readonly candidateId?: string;
      readonly commandId?: string;
      readonly inputScope?:
        | { readonly kind: 'DISCOVERED' }
        | { readonly kind: 'CONTROLLED_NEW'; readonly sourceId: string; readonly sourceRevisionId: string; readonly evidenceSpanId: string };
    },
  ): string | null {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (this.repository.openOfflineEvaluation(programme.programmeId) !== null) return null;
    const policy = this.repository.policyState(programme.programmeId);
    if (policy.state === 'SUSPENDED') return null;
    const active = policy.state === 'ACTIVE' ? this.repository.activeContextPolicy(this.userId, nowMs) : null;
    if (policy.state === 'ACTIVE' && active === null) return null;
    if (requested?.intent === 'RENEW_ACTIVE' && (active === null || active.candidateId !== requested.candidateId)) return null;
    if (requested?.intent === 'RENEW_ACTIVE' || (requested === undefined && active !== null && active.validUntilMs - nowMs <= 7 * 86_400_000)) {
      if (active === null || active.validUntilMs - nowMs > 7 * 86_400_000) return null;
      if (
        contextQaDigest(active.bundle) === behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE) &&
        (active.bundle.cognition.guidanceText !== '' || active.bundle.cognition.maxRetryRounds !== null)
      )
        return this.maybeFreezeCognitionRenewal(programme, policy, active, nowMs);
      return this.maybeFreezeContextRenewal(programme, policy, active, nowMs);
    }
    if (programme.lastAnalysisDay === day) return null;
    const baseline = {
      candidateId: active?.candidateId ?? null,
      evaluationId: active?.evaluationId ?? null,
      budgetPercent: active?.optionalBudgetPercent ?? 100,
      policyRevision: policy.revision,
      bundle: active?.bundle ?? BASELINE_BEHAVIOR_BUNDLE,
      contextPolicy:
        active === null
          ? BASELINE_BEHAVIOR_BUNDLE.context
          : {
              weightMode: active.weightMode,
              route: active.route,
              optionalBudgetPercent: active.optionalBudgetPercent,
            },
    } as const;
    const cut = this.contextCutPreview(nowMs, new Set(this.repository.priorContextVerificationRunIds(programme.programmeId)), baseline.evaluationId);
    if (cut.state !== 'READY') return null;
    const priorRuns = new Set(this.repository.latestContextEvaluationRunIds(programme.programmeId));
    if (cut.units.filter((unit) => unit.runIds.every((runId) => !priorRuns.has(runId))).length < 3) return null;
    const controlled =
      requested?.inputScope?.kind === 'CONTROLLED_NEW' && requested.commandId !== undefined
        ? this.controlledContextUnit(requested.commandId, requested.inputScope, cut.units, programme.programmeId, nowMs)
        : null;
    if (requested?.inputScope?.kind === 'CONTROLLED_NEW' && controlled === null) return null;
    const units = controlled === null ? cut.units : [...cut.units, controlled];
    const dependencies = this.contextFeedbackDependencies(units, programme.programmeId);
    if (dependencies === null) return null;
    const validUntilMs = Math.min(nowMs + SIGNAL_RETENTION_MS, ...units.map((unit) => unit.expiresAtMs));
    if (validUntilMs <= nowMs) return null;
    const evaluationId = randomUUID();
    this.repository.freezeContextEvaluation({
      evaluationId,
      programmeId: programme.programmeId,
      nowMs,
      validUntilMs,
      restoreEpoch: this.repository.currentRestoreEpoch(),
      analysisDay: day,
      baseline,
      units,
      dependencies,
    });
    this.proposeContextCandidate(evaluationId, programme.programmeId, validUntilMs, nowMs, controlled !== null);
    return evaluationId;
  }

  private controlledContextUnit(
    commandId: string,
    scope: { readonly sourceId: string; readonly sourceRevisionId: string; readonly evidenceSpanId: string },
    cutUnits: readonly { readonly groupId: string; readonly split: 'TRAINING' | 'VERIFICATION'; readonly runIds: readonly string[] }[],
    programmeId: string,
    nowMs: number,
  ): (FrozenContextEvaluationUnit & { readonly observedAtMs: number; readonly expiresAtMs: number }) | null {
    const selected = this.sourceEvidence.runFeedback.resolveControlledContextSource({ userId: this.userId, ...scope });
    if (selected === null || cutUnits.length >= 100) return null;
    const analysisScope = exactDataUseScope({ operation: programmeId, source: scope.sourceId, agent: selected.agentRegistrationId });
    if (!this.dataLifecycle.checkEligibility({ useKind: 'EVOLUTION_ANALYSIS', userId: this.userId, scope: analysisScope }).eligible) return null;
    const runIds = [...new Set(cutUnits.flatMap((unit) => unit.runIds))];
    const families = this.agentRuntime.sourceFamiliesForRuns(runIds);
    if (families === null) return null;
    const linkedRuns = new Set(families.filter((family) => family.sourceId === scope.sourceId).map((family) => family.runId));
    const matching = cutUnits.filter((unit) =>
      unit.runIds.some((runId) => {
        const run = this.agentRuntime.findRun(runId);
        return linkedRuns.has(runId) || (run?.agentRegistrationId === selected.agentRegistrationId && run.nativeSessionId === selected.nativeSessionId);
      }),
    );
    if (matching.some((unit) => unit.split !== 'VERIFICATION') || new Set(matching.map((unit) => unit.groupId)).size > 1) return null;
    const groupId =
      matching[0]?.groupId ??
      createHash('sha256')
        .update(
          JSON.stringify(
            [JSON.stringify(['session', selected.agentRegistrationId, selected.nativeSessionId]), JSON.stringify(['source', scope.sourceId])].sort(),
          ),
        )
        .digest('hex');
    const commandSourceId = randomUUID();
    const capture = this.dataLifecycle.grantUse({
      useKind: 'USER_COMMAND_CAPTURE',
      userId: this.userId,
      scope: exactDataUseScope({ source: commandSourceId, operation: commandId }),
    });
    const body = this.sourceEvidence.runFeedback.controlledContextInputText({
      kind: 'ControlledContextInputV1',
      inputId: commandId,
      programmeId,
      sourceId: scope.sourceId,
      sourceRevisionId: scope.sourceRevisionId,
      evidenceSpanId: scope.evidenceSpanId,
      reportedBy: 'USER',
    });
    const command = this.sourceEvidence.runFeedback.record({
      sourceId: commandSourceId,
      userId: this.userId,
      commandId,
      text: body,
      controlledInputId: commandId,
      expectedFeedbackRevision: 0,
      permissionGeneration: capture.generation,
    });
    const commandScope = exactDataUseScope({ operation: programmeId, source: commandSourceId, agent: selected.agentRegistrationId });
    if (!this.dataLifecycle.checkEligibility({ useKind: 'EVOLUTION_ANALYSIS', userId: this.userId, scope: commandScope }).eligible) {
      this.dataLifecycle.grantUse({ useKind: 'EVOLUTION_ANALYSIS', userId: this.userId, scope: commandScope });
    }
    return {
      unitId: createHash('sha256')
        .update(JSON.stringify([scope.sourceRevisionId, scope.evidenceSpanId, commandId]))
        .digest('hex'),
      groupId,
      split: 'VERIFICATION',
      feedbackRefs: [],
      runIds: [],
      observedAtMs: selected.committedAtMs,
      expiresAtMs: nowMs + SIGNAL_RETENTION_MS,
      controlledInput: {
        ...scope,
        commandSourceId,
        commandSourceRevisionId: command.record.sourceRevisionId,
        agentRegistrationId: selected.agentRegistrationId,
        maxItems: this.configurationCatalog.effectiveContextMaxItems(),
        outputBudgetChars: this.configurationCatalog.effectiveContextOutputBudgetChars(),
        expiresAtMs: nowMs + SIGNAL_RETENTION_MS,
      },
    };
  }

  protected contextFeedbackDependencies(units: readonly FrozenContextEvaluationUnit[], programmeId: string): EvolutionDependency[] | null {
    const dependencies = new Map<string, EvolutionDependency>();
    const add = (dependency: EvolutionDependency) => dependencies.set(JSON.stringify(dependency), dependency);
    for (const unit of units) {
      if (unit.controlledInput !== undefined) {
        const controlled = unit.controlledInput;
        const source = this.sourceEvidence.runFeedback.resolveControlledContextSource({
          userId: this.userId,
          sourceId: controlled.sourceId,
          sourceRevisionId: controlled.sourceRevisionId,
          evidenceSpanId: controlled.evidenceSpanId,
        });
        if (
          source?.agentRegistrationId !== controlled.agentRegistrationId ||
          !this.sourceEvidence.isSourceRevisionAvailable(controlled.commandSourceId, controlled.commandSourceRevisionId)
        )
          return null;
        for (const [sourceId, sourceRevisionId] of [
          [controlled.sourceId, controlled.sourceRevisionId],
          [controlled.commandSourceId, controlled.commandSourceRevisionId],
        ] as const) {
          const access = this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({ operation: programmeId, source: sourceId, agent: controlled.agentRegistrationId }),
          });
          if (!access.eligible || access.matchedGrants.length !== 1) return null;
          const grant = access.matchedGrants[0]!;
          add({ owner: 'SE', refKind: 'SOURCE', refId: sourceId, refGeneration: sourceRevisionId });
          add({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
        }
      }
      for (const feedbackRef of unit.feedbackRefs) {
        const header = this.sourceEvidence.readEvolutionFeedbackHeader(feedbackRef.sourceRef);
        if (header === null || header.sourceRevisionId !== feedbackRef.sourceVersion) return null;
        add({ owner: 'SE', refKind: 'SOURCE', refId: header.sourceId, refGeneration: header.sourceRevisionId });
        for (const runId of unit.runIds) {
          const run = this.agentRuntime.findRun(runId);
          if (run === null || this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null) return null;
          const eligibility = this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({ operation: programmeId, source: header.sourceId, agent: run.agentRegistrationId }),
          });
          if (!eligibility.eligible || eligibility.matchedGrants.length !== 1) return null;
          const grant = eligibility.matchedGrants[0]!;
          add({ owner: 'AR', refKind: 'RUN', refId: runId, refGeneration: '1' });
          add({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
        }
      }
    }
    return [...dependencies.values()];
  }

  private maybeFreezeContextRenewal(
    programme: EvolutionProgramme,
    policy: ReturnType<EvolutionRepository['policyState']>,
    active: NonNullable<ReturnType<EvolutionRepository['activeContextPolicy']>>,
    nowMs: number,
  ): string | null {
    if (this.repository.hasContextRenewal(active.evaluationId) || !this.validEvaluationDependencies(active.evaluationId)) return null;
    const startedAtMs = this.repository.activeContextObservationStartedAt(active.evaluationId);
    if (startedAtMs === null) return null;
    const excluded = new Set([
      ...this.repository.priorContextVerificationRunIds(programme.programmeId),
      ...this.repository.latestContextEvaluationRunIds(programme.programmeId),
    ]);
    const cut = this.contextCutPreview(nowMs, excluded, active.evaluationId);
    if (cut.state !== 'READY') return null;
    const units = cut.units.filter((unit) => unit.observedAtMs >= startedAtMs).map((unit): FrozenContextEvaluationUnit => ({ ...unit, split: 'VERIFICATION' }));
    if (units.length < 12 || new Set(units.map((unit) => unit.groupId)).size < 3) return null;
    const cognition =
      active.bundle.cognition.guidanceText !== '' || active.bundle.cognition.maxRetryRounds !== null
        ? this.cognitionRenewalEvidence(programme, active, nowMs)
        : null;
    if ((active.bundle.cognition.guidanceText !== '' || active.bundle.cognition.maxRetryRounds !== null) && cognition === null) return null;
    if (units.length + (cognition?.units.length ?? 0) > 100) return null;
    const dependencies = this.contextFeedbackDependencies(units, programme.programmeId);
    if (dependencies === null) return null;
    const contextAssetId = this.repository.contextAssetId(active.candidateId);
    if (contextAssetId === null) return null;
    const asset = this.contextAssetSupport(programme.programmeId, contextAssetId);
    if (asset === null) return null;
    const validUntilMs = Math.min(
      nowMs + SIGNAL_RETENTION_MS,
      ...cut.units.map((unit) => unit.expiresAtMs),
      asset.expiresAtMs,
      cognition?.validUntilMs ?? Number.MAX_SAFE_INTEGER,
    );
    if (validUntilMs <= nowMs) return null;
    const allDependencies = new Map<string, EvolutionDependency>();
    for (const dependency of [...dependencies, ...asset.dependencies, ...(cognition?.dependencies ?? [])])
      allDependencies.set(JSON.stringify(dependency), dependency);
    if (allDependencies.size > 1_000) return null;
    const evaluationId = randomUUID();
    this.repository.freezeContextRenewal({
      evaluationId,
      programmeId: programme.programmeId,
      candidateId: active.candidateId,
      nowMs,
      validUntilMs,
      restoreEpoch: this.repository.currentRestoreEpoch(),
      baseline: {
        candidateId: active.candidateId,
        evaluationId: active.evaluationId,
        budgetPercent: active.optionalBudgetPercent,
        policyRevision: policy.revision,
        bundle: active.bundle,
        contextPolicy: {
          weightMode: active.weightMode,
          route: active.route,
          optionalBudgetPercent: active.optionalBudgetPercent,
        },
      },
      units,
      dependencies: [...allDependencies.values()],
      remote: asset.remote,
      ...(cognition === null ? {} : { cognition }),
    });
    return evaluationId;
  }

  protected contextAssetSupport(
    programmeId: string,
    candidateId: string,
  ): {
    readonly dependencies: readonly EvolutionDependency[];
    readonly expiresAtMs: number;
    readonly remote: boolean;
  } | null {
    const trainingEvaluationId = this.repository.candidateTrainingEvaluationId(candidateId);
    if (trainingEvaluationId === null) return null;
    const candidate = this.repository.contextCandidatePolicy(candidateId);
    if (candidate === null) return null;
    const trainingSummary = this.repository.evaluationSummary(this.userId, trainingEvaluationId);
    if (trainingSummary?.baselineBudgetPercent !== 100 && trainingSummary?.baselineBudgetPercent !== 75) return null;
    const trainingIdentity = this.repository.activationCandidate(this.userId, trainingEvaluationId);
    if (trainingIdentity === null || !this.candidateQaReady(trainingEvaluationId, trainingIdentity.payloadDigest, 'TRAINING')) return null;
    const training = this.repository.trainingContextUnits(trainingEvaluationId);
    if (training.length < 8) return null;
    const trainingDependencies = this.contextFeedbackDependencies(training, programmeId);
    if (trainingDependencies === null) return null;
    const dependencies = new Map<string, EvolutionDependency>();
    const add = (dependency: EvolutionDependency) => dependencies.set(JSON.stringify(dependency), dependency);
    for (const dependency of trainingDependencies) add(dependency);
    let expiresAtMs = Number.MAX_SAFE_INTEGER;
    for (const unit of training) {
      const input = this.contextUnitInput(unit, programmeId);
      if (input.state !== 'READY') return null;
      if (!candidate.remote) {
        if (candidate.context.weightMode !== 'EQUAL' || candidate.context.route !== 'CURRENT' || candidate.context.optionalBudgetPercent === 100) return null;
        const compared = this.compareContextUnit(unit, programmeId, trainingSummary.baselineBudgetPercent, candidate.context.optionalBudgetPercent);
        if (compared.state !== 'READY') return null;
      }
      expiresAtMs = Math.min(expiresAtMs, input.expiresAtMs);
      if (input.inputRef.kind !== 'EXACT_SOURCE') return null;
      add({ owner: 'CT', refKind: 'PACK', refId: input.inputRef.packId, refGeneration: String(input.expiresAtMs) });
      for (const source of input.evidenceSources) {
        add({ owner: 'SE', refKind: 'SOURCE', refId: source.sourceId, refGeneration: source.sourceRevisionId });
        for (const runId of unit.runIds) {
          const run = this.agentRuntime.findRun(runId);
          if (run === null) return null;
          const access = this.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: this.userId,
            scope: exactDataUseScope({ operation: programmeId, source: source.sourceId, agent: run.agentRegistrationId }),
          });
          if (!access.eligible || access.matchedGrants.length !== 1) return null;
          const grant = access.matchedGrants[0]!;
          add({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
        }
      }
    }
    return { dependencies: [...dependencies.values()], expiresAtMs, remote: candidate.remote };
  }

  private proposeContextCandidate(evaluationId: string, programmeId: string, validUntilMs: number, nowMs: number, fullPreview = false): void {
    const baseline = this.repository.contextBaseline(evaluationId);
    const training = this.repository.trainingContextUnits(evaluationId);
    const localBudget = this.context.listOnlyByUserChoice() ? this.budgetCandidate(training, programmeId, baseline.contextPolicy) : null;
    const proposal = localBudget ?? this.remoteCandidate(training, programmeId, baseline.contextPolicy);
    const bundle: BehaviorPolicyBundle | null = proposal === null ? null : { ...baseline.bundle, context: proposal.context };
    this.repository.settleContextProposal({
      evaluationId,
      programmeId,
      candidateId: bundle === null ? null : randomUUID(),
      bundleJson: bundle === null ? null : JSON.stringify(bundle),
      payloadDigest: bundle === null ? null : behaviorPolicyDigest(bundle),
      validUntilMs,
      parentCandidateId: baseline.candidateId,
      reasonCode: proposal?.reasonCode ?? 'INSUFFICIENT_TRAINING_SIGNAL',
      nextStep: localBudget !== null && !fullPreview ? 'LOCAL' : 'SELECT',
      nowMs,
    });
  }

  private budgetCandidate(
    training: readonly FrozenContextEvaluationUnit[],
    programmeId: string,
    baseline: ContextSelectionPolicy,
  ): { readonly context: ContextSelectionPolicy; readonly reasonCode: string } | null {
    const nextBudget = baseline.optionalBudgetPercent === 100 ? 75 : baseline.optionalBudgetPercent === 75 ? 50 : null;
    if (nextBudget === null) return null;
    const issueGroups = new Set<string>();
    let issueUnits = 0;
    let baselineChars = 0;
    let candidateChars = 0;
    let processed = 0;
    for (const unit of training) {
      const compared = this.compareContextUnit(unit, programmeId, baseline.optionalBudgetPercent, nextBudget);
      if (compared.state !== 'READY') return null;
      if (compared.result.droppedIrrelevantCount > 0) {
        issueUnits += 1;
        issueGroups.add(unit.groupId);
      }
      baselineChars += compared.result.baselineOrdinaryChars;
      candidateChars += compared.result.candidateOrdinaryChars;
      processed += 1;
    }
    if (
      training.length < 8 ||
      processed !== training.length ||
      baselineChars === 0 ||
      issueUnits < 3 ||
      issueGroups.size < 2 ||
      candidateChars > baselineChars * 0.9
    )
      return null;
    return { context: { ...baseline, optionalBudgetPercent: nextBudget }, reasonCode: 'CONTEXT_OPTIONAL_BUDGET' };
  }

  private remoteCandidate(
    training: readonly FrozenContextEvaluationUnit[],
    programmeId: string,
    baseline: ContextSelectionPolicy,
  ): { readonly context: ContextSelectionPolicy; readonly reasonCode: string } | null {
    const facts = training.flatMap((unit) => {
      const input = this.contextUnitInput(unit, programmeId);
      if (input.state !== 'READY' || input.inputRef.kind !== 'EXACT_SOURCE') return [];
      const route = this.context.evaluationRouteFacts(input.inputRef.packId);
      return route === null ? [] : [{ groupId: unit.groupId, input, route }];
    });
    if (facts.length < 8) return null;
    const supported = (predicate: (fact: (typeof facts)[number]) => boolean) => {
      const matching = facts.filter(predicate);
      return matching.length >= 3 && new Set(matching.map((fact) => fact.groupId)).size >= 2;
    };
    if (baseline.route !== 'LEXICAL_ONLY' && supported((fact) => fact.route.vectorState === 'DISABLED_FAILURE')) {
      return { context: { ...baseline, route: 'LEXICAL_ONLY', weightMode: 'EQUAL' }, reasonCode: 'CONTEXT_VECTOR_FAILURE' };
    }
    if (baseline.route === 'CURRENT' && supported((fact) => fact.route.rerankState === 'DISABLED_FAILURE')) {
      return { context: { ...baseline, route: 'HYBRID_NO_RERANK' }, reasonCode: 'CONTEXT_RERANK_FAILURE' };
    }
    if (supported((fact) => fact.input.neededRevisionIds.length > 0 && fact.route.vectorState === 'USED')) {
      const context = { ...baseline, route: 'CURRENT' as const, weightMode: 'VECTOR_HEAVY' as const };
      if (JSON.stringify(context) !== JSON.stringify(baseline)) return { context, reasonCode: 'CONTEXT_NEEDED_MISSING' };
    }
    if (supported((fact) => fact.input.irrelevantRevisionIds.length > 0 && fact.route.vectorState === 'USED')) {
      const context = { ...baseline, weightMode: 'LEXICAL_HEAVY' as const };
      if (JSON.stringify(context) !== JSON.stringify(baseline)) return { context, reasonCode: 'CONTEXT_IRRELEVANT' };
    }
    if (supported((fact) => fact.input.reasonCodes.includes('TOO_LONG'))) {
      const nextBudget = baseline.optionalBudgetPercent === 100 ? 75 : baseline.optionalBudgetPercent === 75 ? 50 : null;
      if (nextBudget !== null) return { context: { ...baseline, optionalBudgetPercent: nextBudget }, reasonCode: 'CONTEXT_TOO_LONG' };
    }
    return null;
  }
}
