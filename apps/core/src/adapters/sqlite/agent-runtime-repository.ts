import {
  AgentRuntimeContextBaseMismatch,
  AgentRuntimeContextRefreshLimitReached,
  AgentRuntimeContextRequestConflict,
  AgentRuntimeContextRequestInFlight,
  AgentRuntimeExposureSettlementLost,
  AgentRuntimeRunDeleted,
  AgentRuntimeRunUnknown,
  AgentRuntimeStateCorrupt,
  type NewRunRecord,
} from '../../modules/agent-runtime/agent-runtime.js';
import type {
  ContextDeliveryResult,
  ContextExposureRecord,
  RunCoordinationRecord,
  RunFactLinkRecord,
} from '../../modules/agent-runtime/agent-runtime-contract.js';
import { RunFactLinkRecordSchema } from '../../modules/agent-runtime/agent-runtime-contract.js';
import { initialContextRequestId, nativeRunKey } from '../../modules/agent-runtime/agent-runtime-identity.js';
import type { AgentRuntimeRepository, ExposureSettlementInput } from '../../modules/agent-runtime/agent-runtime-persistence-contract.js';
import { SqliteAgentRunControlsRepository } from './agent-run-controls-repository.js';
import { SqliteAgentRunFeedbackRepository } from './agent-run-feedback-repository.js';
import {
  EXPOSURE_COLUMNS,
  type ExposureRow,
  parseDeliveryResult,
  parseExposureRow,
  parseRunRow,
  RUN_COLUMNS,
  type RunRow,
  readExposureAuthorization,
} from './agent-runtime-repository-records.js';
import type { SqliteDatabase } from './database.js';

/** SQLite adapter for AgentRuntime; it only touches ar_* tables. */
export class SqliteAgentRuntimeRepository implements AgentRuntimeRepository {
  readonly runFeedback: SqliteAgentRunFeedbackRepository;
  readonly runControls: SqliteAgentRunControlsRepository;

  constructor(private readonly db: SqliteDatabase) {
    this.runFeedback = new SqliteAgentRunFeedbackRepository(db);
    this.runControls = new SqliteAgentRunControlsRepository(db);
  }

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  ensureRun(
    record: NewRunRecord,
    runIsDeleted: (runKey: string) => boolean = () => false,
  ): { readonly record: RunCoordinationRecord; readonly changed: boolean } {
    return this.db.transaction(() => {
      const restoreEpoch = this.currentRestoreEpoch();
      const runKey = nativeRunKey({ restoreEpoch, ...record });
      if (runIsDeleted(runKey)) throw new AgentRuntimeRunDeleted();
      const existing = this.findRunByKey(runKey);
      if (existing === null) return { record: this.insertRun(record, restoreEpoch, runKey), changed: true };
      if (existing.state === 'OPEN' && (existing.observability !== 'OBSERVABLE' || existing.agentSessionGeneration !== record.agentSessionGeneration)) {
        this.db.run(
          `UPDATE ar_run_coordination_records
           SET observability = 'OBSERVABLE', agent_session_generation = ?, revision = revision + 1,
               last_observed_at_ms = ?
           WHERE run_id = ?`,
          record.agentSessionGeneration,
          Date.now(),
          existing.runId,
        );
        return { record: this.findRunById(existing.runId)!, changed: true };
      }
      return { record: existing, changed: false };
    });
  }

  beginInitialExposure(record: NewRunRecord, exposureId: string, runIsDeleted: (runKey: string) => boolean = () => false) {
    return this.db.transaction(() => {
      const run = this.ensureRun(record, runIsDeleted).record;
      if (!run.initialContextEligible || run.state !== 'OPEN' || run.observability !== 'OBSERVABLE') {
        return { record: run, exposureId, requestId: initialContextRequestId(run.runKey), createdExposure: false, settled: null };
      }
      const requestId = initialContextRequestId(run.runKey);
      const existing = this.db.get<{ exposure_id: string; status: string }>(
        `SELECT exposure_id, status FROM ar_context_delivery_results
         WHERE run_id = ? AND request_kind = 'INITIAL'`,
        run.runId,
      );
      if (existing !== undefined) {
        return {
          record: run,
          exposureId: existing.exposure_id,
          requestId,
          createdExposure: false,
          settled: existing.status === 'SETTLED' ? this.findDeliveryByExposureId(existing.exposure_id) : null,
        };
      }
      const now = Date.now();
      this.db.run(
        `INSERT INTO ar_context_delivery_results (
           exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
           request_fingerprint, status, outcome, detail_code, context_pack_identity, duration_ms,
           context_permission_generation, deletion_generation_observed, conversation_capture_generation, agent_session_generation,
           handoff, created_at_ms, settled_at_ms
         ) VALUES (?, ?, ?, 1, 'INITIAL', NULL, ?, 'PREPARING', NULL, NULL, NULL, NULL,
                   ?, ?, ?, ?, 'NOT_ATTEMPTED', ?, NULL)`,
        exposureId,
        run.runId,
        requestId,
        requestId,
        run.contextPermissionGeneration,
        run.deletionGenerationObserved,
        run.conversationCaptureGeneration,
        run.agentSessionGeneration,
        now,
      );
      this.db.run('UPDATE ar_run_coordination_records SET revision = revision + 1 WHERE run_id = ?', run.runId);
      return { record: this.findRunById(run.runId)!, exposureId, requestId, createdExposure: true, settled: null };
    });
  }

  beginExplicitExposure(input: {
    readonly runId: string;
    readonly exposureId: string;
    readonly requestId: string;
    readonly baseExposureId: string;
    readonly requestFingerprint: string;
    readonly contextPermissionGeneration: number;
    readonly deletionGenerationObserved: number;
    readonly conversationCaptureGeneration: number;
    readonly agentSessionGeneration: number;
  }) {
    return this.db.transaction(() => {
      const run = this.findRunById(input.runId);
      if (run === null) throw new AgentRuntimeRunUnknown(input.runId);
      const existing = this.db.get<{
        exposure_id: string;
        run_id: string;
        base_exposure_id: string | null;
        request_fingerprint: string;
        status: string;
      }>(
        `SELECT exposure_id, run_id, base_exposure_id, request_fingerprint, status
         FROM ar_context_delivery_results WHERE request_id = ?`,
        input.requestId,
      );
      if (existing !== undefined) {
        if (
          existing.run_id !== input.runId ||
          existing.base_exposure_id !== input.baseExposureId ||
          existing.request_fingerprint !== input.requestFingerprint
        ) {
          throw new AgentRuntimeContextRequestConflict();
        }
        return {
          record: run,
          exposureId: existing.exposure_id,
          requestId: input.requestId,
          createdExposure: false,
          settled: existing.status === 'SETTLED' ? this.findDeliveryByExposureId(existing.exposure_id) : null,
        };
      }
      const latest = this.db.get<{ exposure_id: string; attempt_no: number }>(
        `SELECT exposure_id, attempt_no FROM ar_context_delivery_results
         WHERE run_id = ? AND status = 'SETTLED' ORDER BY attempt_no DESC LIMIT 1`,
        input.runId,
      );
      if (latest === undefined || latest.exposure_id !== input.baseExposureId) throw new AgentRuntimeContextBaseMismatch();
      const preparing = this.db.get<{ exposure_id: string }>(
        `SELECT exposure_id FROM ar_context_delivery_results WHERE run_id = ? AND status = 'PREPARING' LIMIT 1`,
        input.runId,
      );
      if (preparing !== undefined) throw new AgentRuntimeContextRequestInFlight();
      const refreshCount =
        this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM ar_context_delivery_results WHERE run_id = ? AND request_kind = 'EXPLICIT_REFRESH'`,
          input.runId,
        )?.count ?? 0;
      if (!Number.isSafeInteger(refreshCount)) throw new AgentRuntimeStateCorrupt();
      if (refreshCount >= run.refreshLimit) throw new AgentRuntimeContextRefreshLimitReached();
      const attemptNo = latest.attempt_no + 1;
      if (attemptNo > 3) throw new AgentRuntimeContextRefreshLimitReached();
      const now = Date.now();
      this.db.run(
        `INSERT INTO ar_context_delivery_results (
           exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
           request_fingerprint, status, outcome, detail_code, context_pack_identity, duration_ms,
           context_permission_generation, deletion_generation_observed, conversation_capture_generation, agent_session_generation,
           handoff, created_at_ms, settled_at_ms
         ) VALUES (?, ?, ?, ?, 'EXPLICIT_REFRESH', ?, ?, 'PREPARING', NULL, NULL, NULL, NULL,
                   ?, ?, ?, ?, 'NOT_ATTEMPTED', ?, NULL)`,
        input.exposureId,
        input.runId,
        input.requestId,
        attemptNo,
        input.baseExposureId,
        input.requestFingerprint,
        input.contextPermissionGeneration,
        input.deletionGenerationObserved,
        input.conversationCaptureGeneration,
        input.agentSessionGeneration,
        now,
      );
      this.db.run('UPDATE ar_run_coordination_records SET revision = revision + 1 WHERE run_id = ?', input.runId);
      return {
        record: this.findRunById(input.runId)!,
        exposureId: input.exposureId,
        requestId: input.requestId,
        createdExposure: true,
        settled: null,
      };
    });
  }

  currentRestoreEpoch(): number {
    const value = this.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
    if (!Number.isSafeInteger(value) || value === undefined || value < 0) throw new AgentRuntimeStateCorrupt();
    return value;
  }

  private insertRun(record: NewRunRecord, restoreEpoch: number, runKey: string): RunCoordinationRecord {
    this.db.run(
      `INSERT INTO ar_run_coordination_records
         (run_id, run_key, turn_id, restore_epoch, revision, fidelity,
          agent_registration_id, connector_installation_id, agent_session_generation,
          native_session_id, native_turn_id, initial_context_eligible,
          context_permission_generation, deletion_generation_observed, conversation_capture_generation,
          refresh_limit, context_config_revision, context_timeout_ms, context_max_items, context_max_chars,
          policy_candidate_id, policy_evaluation_id, policy_validity_generation,
          policy_payload_digest, policy_expires_at_ms, model_switch_revision,
          observability, state, created_at_ms, last_observed_at_ms)
       VALUES (?, ?, ?, ?, 1, 'TURN_BOUNDED',
               ?, ?, ?, ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?, ?,
               ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?)`,
      record.runId,
      runKey,
      record.turnId,
      restoreEpoch,
      record.agentRegistrationId,
      record.connectorInstallationId,
      record.agentSessionGeneration,
      record.nativeSessionId,
      record.nativeTurnId,
      record.initialContextEligible ? 1 : 0,
      record.contextPermissionGeneration,
      record.deletionGenerationObserved,
      record.conversationCaptureGeneration,
      record.refreshLimit,
      record.contextConfigRevision,
      record.contextTimeoutMs,
      record.contextMaxItems,
      record.contextMaxChars,
      record.policy?.candidateId ?? null,
      record.policy?.evaluationId ?? null,
      record.policy?.validityGeneration ?? null,
      record.policy?.payloadDigest ?? null,
      record.policy?.validUntilMs ?? null,
      record.modelSwitchRevision ?? 0,
      record.observability,
      record.state,
      Date.now(),
      Date.now(),
    );
    const created = this.findRunById(record.runId);
    if (created === null) {
      throw new AgentRuntimeStateCorrupt();
    }
    return created;
  }

  private findRunByKey(runKey: string): RunCoordinationRecord | null {
    const row = this.db.get<RunRow>(`${RUN_COLUMNS} FROM ar_run_coordination_records WHERE run_key = ?`, runKey);
    return row === undefined ? null : parseRunRow(row);
  }

  findRunById(runId: string): RunCoordinationRecord | null {
    const row = this.db.get<RunRow>(`${RUN_COLUMNS} FROM ar_run_coordination_records WHERE run_id = ?`, runId);
    return row === undefined ? null : parseRunRow(row);
  }

  listRunsPage(input: {
    agentRegistrationId: string | null;
    state: 'OPEN' | 'ENDED' | null;
    after: { createdAtMs: number; runId: string } | null;
    limit: number;
  }) {
    const predicates: string[] = [];
    const parameters: Array<string | number> = [];
    if (input.agentRegistrationId !== null) {
      predicates.push('agent_registration_id = ?');
      parameters.push(input.agentRegistrationId);
    }
    if (input.state !== null) {
      predicates.push('state = ?');
      parameters.push(input.state);
    }
    if (input.after !== null) {
      predicates.push('(created_at_ms < ? OR (created_at_ms = ? AND run_id < ?))');
      parameters.push(input.after.createdAtMs, input.after.createdAtMs, input.after.runId);
    }
    const where = predicates.length === 0 ? '' : `WHERE ${predicates.join(' AND ')}`;
    const rows = this.db.all<RunRow>(
      `${RUN_COLUMNS} FROM ar_run_coordination_records ${where}
       ORDER BY created_at_ms DESC, run_id DESC LIMIT ?`,
      ...parameters,
      input.limit + 1,
    );
    const page = rows.slice(0, input.limit).map(parseRunRow);
    const last = page.at(-1);
    return {
      runs: page,
      nextCursor: rows.length > input.limit && last !== undefined ? { createdAtMs: last.createdAtMs, runId: last.runId } : null,
    };
  }

  latestExposuresForRuns(runIds: readonly string[]): ReadonlyMap<string, ContextExposureRecord> {
    if (runIds.length === 0) return new Map();
    const placeholders = runIds.map(() => '?').join(', ');
    const rows = this.db.all<ExposureRow>(
      `SELECT ${EXPOSURE_COLUMNS}
       FROM ar_context_delivery_results
       WHERE run_id IN (${placeholders})
       ORDER BY run_id, attempt_no DESC`,
      ...runIds,
    );
    const latest = new Map<string, ContextExposureRecord>();
    for (const row of rows) {
      if (latest.has(row.run_id)) continue;
      latest.set(row.run_id, parseExposureRow(row));
    }
    return latest;
  }

  feedbackCountsForRuns(runIds: readonly string[]): ReadonlyMap<string, number> {
    if (runIds.length === 0) return new Map();
    const placeholders = runIds.map(() => '?').join(', ');
    const rows = this.db.all<{ run_id: string; feedback_count: number }>(
      `SELECT run_id, COUNT(DISTINCT source_id) AS feedback_count
       FROM ar_run_fact_links
       WHERE kind = 'USER_FEEDBACK' AND run_id IN (${placeholders})
       GROUP BY run_id`,
      ...runIds,
    );
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!Number.isSafeInteger(row.feedback_count) || row.feedback_count < 0) throw new AgentRuntimeStateCorrupt();
      counts.set(row.run_id, row.feedback_count);
    }
    return counts;
  }

  inspectRun(runId: string, factLimit: number) {
    return this.db.transaction(() => {
      const run = this.findRunById(runId);
      if (run === null) return null;
      const exposures = this.listExposures(runId);
      const facts = this.listRunFactsPage({ runId, after: null, limit: factLimit });
      if (facts === null) throw new AgentRuntimeStateCorrupt();
      return { run, exposures, facts: facts.facts, nextFactCursor: facts.nextCursor };
    });
  }

  listRunFactsPage(input: {
    runId: string;
    after: { createdAtMs: number; linkId: string } | null;
    limit: number;
  }): { facts: readonly RunFactLinkRecord[]; nextCursor: { createdAtMs: number; linkId: string } | null } | null {
    if (this.findRunById(input.runId) === null) return null;
    const cursor = input.after === null ? '' : 'AND (created_at_ms < ? OR (created_at_ms = ? AND link_id < ?))';
    const parameters = input.after === null ? [input.runId] : [input.runId, input.after.createdAtMs, input.after.createdAtMs, input.after.linkId];
    const rows = this.db.all<{
      link_id: string;
      run_id: string;
      exposure_id: string | null;
      kind: string;
      source_id: string | null;
      source_revision_id: string | null;
      evidence_span_id: string | null;
      native_session_id: string | null;
      native_turn_id: string | null;
      cognition_id: string | null;
      cognitive_revision_id: string | null;
      ordinal: number | null;
      command_id: string | null;
      created_at_ms: number;
    }>(
      `SELECT link_id, run_id, exposure_id, kind, source_id, source_revision_id,
              evidence_span_id, native_session_id, native_turn_id,
              cognition_id, cognitive_revision_id, ordinal, command_id, created_at_ms
       FROM ar_run_fact_links WHERE run_id = ? ${cursor}
       ORDER BY created_at_ms DESC, link_id DESC LIMIT ?`,
      ...parameters,
      input.limit + 1,
    );
    const facts = rows.slice(0, input.limit).map((row) =>
      RunFactLinkRecordSchema.parse({
        linkId: row.link_id,
        runId: row.run_id,
        exposureId: row.exposure_id,
        kind: row.kind,
        sourceId: row.source_id,
        sourceRevisionId: row.source_revision_id,
        evidenceSpanId: row.evidence_span_id,
        nativeSessionId: row.native_session_id,
        nativeTurnId: row.native_turn_id,
        cognitionId: row.cognition_id,
        cognitiveRevisionId: row.cognitive_revision_id,
        ordinal: row.ordinal,
        commandId: row.command_id,
        createdAtMs: row.created_at_ms,
      }),
    );
    const last = facts.at(-1);
    return {
      facts,
      nextCursor: rows.length > input.limit && last !== undefined ? { createdAtMs: last.createdAtMs, linkId: last.linkId } : null,
    };
  }

  sourceFamiliesForRuns(runIds: readonly string[]): readonly { readonly runId: string; readonly sourceId: string }[] | null {
    if (runIds.length === 0) return [];
    if (runIds.length > 100) throw new AgentRuntimeStateCorrupt();
    const rows = this.db.all<{ runId: string; sourceId: string }>(
      `SELECT DISTINCT run_id AS runId, source_id AS sourceId FROM ar_run_fact_links
       WHERE run_id IN (${runIds.map(() => '?').join(', ')})
         AND kind IN ('SOURCE_TURN', 'SOURCE_RESULT') AND source_id IS NOT NULL
       ORDER BY run_id, source_id LIMIT 1001`,
      ...runIds,
    );
    return rows.length > 1000 ? null : rows;
  }

  sourceNativeSessionKeys(sourceId: string): readonly string[] | null {
    const rows = this.db.all<{ agentRegistrationId: string; nativeSessionId: string | null }>(
      `SELECT DISTINCT run.agent_registration_id AS agentRegistrationId, run.native_session_id AS nativeSessionId
       FROM ar_run_fact_links AS link
       JOIN ar_run_coordination_records AS run ON run.run_id = link.run_id
       WHERE link.source_id = ? AND link.kind IN ('SOURCE_TURN', 'SOURCE_RESULT', 'USER_FEEDBACK')
       ORDER BY run.agent_registration_id, run.native_session_id LIMIT 21`,
      sourceId,
    );
    return rows.length > 20 || rows.some((row) => !row.nativeSessionId)
      ? null
      : rows.map((row) => JSON.stringify([row.agentRegistrationId, row.nativeSessionId]));
  }

  deletionImpact(runId: string) {
    if (this.findRunById(runId) === null) return null;
    const exposureCount = this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_context_delivery_results WHERE run_id = ?', runId)?.count ?? 0;
    const factLinkCount = this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE run_id = ?', runId)?.count ?? 0;
    const retainedSourceCount =
      this.db.get<{ count: number }>(
        `SELECT COUNT(DISTINCT source_id) AS count FROM ar_run_fact_links
         WHERE run_id = ? AND source_id IS NOT NULL`,
        runId,
      )?.count ?? 0;
    return { exposureCount, factLinkCount, retainedSourceCount };
  }

  deleteRunBatch(runId: string, factLimit: number): boolean {
    if (!Number.isSafeInteger(factLimit) || factLimit < 1) throw new AgentRuntimeStateCorrupt();
    this.db.run(
      `DELETE FROM ar_run_fact_links WHERE rowid IN (
         SELECT rowid FROM ar_run_fact_links
         WHERE run_id = ? ORDER BY created_at_ms, link_id LIMIT ?
       )`,
      runId,
      factLimit,
    );
    if (this.db.get('SELECT 1 FROM ar_run_fact_links WHERE run_id = ? LIMIT 1', runId) !== undefined) return false;
    this.db.run(
      `DELETE FROM ar_capability_tool_requests WHERE (caller_key, request_id) IN (
        SELECT caller_key, request_id FROM ar_capability_tool_requests WHERE run_id = ? ORDER BY caller_key, request_id LIMIT ?
      )`,
      runId,
      factLimit,
    );
    if (this.db.get('SELECT 1 FROM ar_capability_tool_requests WHERE run_id = ? LIMIT 1', runId) !== undefined) return false;
    this.db.run('DELETE FROM ar_context_delivery_results WHERE run_id = ?', runId);
    this.db.run('DELETE FROM ar_run_coordination_records WHERE run_id = ?', runId);
    return true;
  }

  private listExposures(runId: string): readonly ContextExposureRecord[] {
    return this.db
      .all<ExposureRow>(
        `SELECT ${EXPOSURE_COLUMNS}
         FROM ar_context_delivery_results WHERE run_id = ? ORDER BY attempt_no`,
        runId,
      )
      .map(parseExposureRow);
  }

  settleExposure(input: ExposureSettlementInput): ContextDeliveryResult {
    return this.db.transaction(() => this.settleExposureInTransaction(input));
  }

  settleExposureInContextTransaction(input: {
    runId: string;
    exposureId: string;
    outcome: 'PREPARED' | 'EMPTY';
    contextPackIdentity: string;
    durationMs: number;
    includedRevisionRefs: readonly {
      readonly cognitionId: string;
      readonly cognitiveRevisionId: string;
      readonly ordinal: number;
    }[];
  }): ContextDeliveryResult {
    const settled = this.settleExposureInTransaction({ ...input, detailCode: null }, true);
    const createdAtMs = Date.now();
    for (const reference of input.includedRevisionRefs) {
      this.db.run(
        `INSERT INTO ar_run_fact_links (
           link_id, run_id, exposure_id, kind, cognition_id, cognitive_revision_id, ordinal, created_at_ms
         ) VALUES (?, ?, ?, 'CONTEXT_COGNITION', ?, ?, ?, ?)`,
        `context:${input.exposureId}:${reference.ordinal}`,
        input.runId,
        input.exposureId,
        reference.cognitionId,
        reference.cognitiveRevisionId,
        reference.ordinal,
        createdAtMs,
      );
    }
    return settled;
  }

  private settleExposureInTransaction(input: ExposureSettlementInput, rejectLost = false): ContextDeliveryResult {
    const now = Date.now();
    const handoff = input.outcome === 'PREPARED' ? 'UNCONFIRMED' : 'NOT_ATTEMPTED';
    const updated = this.db.run(
      `UPDATE ar_context_delivery_results
       SET status = 'SETTLED', outcome = ?, detail_code = ?, context_pack_identity = ?,
           duration_ms = ?, handoff = ?, settled_at_ms = ?
       WHERE exposure_id = ? AND run_id = ? AND status = 'PREPARING'`,
      input.outcome,
      input.detailCode,
      input.contextPackIdentity,
      input.durationMs,
      handoff,
      now,
      input.exposureId,
      input.runId,
    );
    if (updated.changes === 1) {
      this.db.run('UPDATE ar_run_coordination_records SET revision = revision + 1 WHERE run_id = ?', input.runId);
    } else if (rejectLost) {
      throw new AgentRuntimeExposureSettlementLost(input.runId, input.exposureId);
    }
    const result = this.findDeliveryByExposureId(input.exposureId);
    if (result === null) {
      if (this.findRunById(input.runId) === null) throw new AgentRuntimeRunDeleted();
      throw new AgentRuntimeStateCorrupt();
    }
    return result;
  }

  detachAllOpenRuns(): number {
    return this.db.transaction(() => {
      const now = Date.now();
      this.db.run(
        `UPDATE ar_run_coordination_records SET revision = revision + 1
         WHERE run_id IN (SELECT run_id FROM ar_context_delivery_results WHERE status = 'PREPARING')`,
      );
      this.db.run(
        `UPDATE ar_context_delivery_results
         SET status = 'SETTLED', outcome = 'UNAVAILABLE', detail_code = 'CORE_RESTARTED',
             duration_ms = 0, handoff = 'NOT_ATTEMPTED', settled_at_ms = ?
         WHERE status = 'PREPARING'`,
        now,
      );
      return this.db.run(
        `UPDATE ar_run_coordination_records
         SET observability = 'UNOBSERVABLE', revision = revision + 1
         WHERE state = 'OPEN' AND observability = 'OBSERVABLE'`,
      ).changes;
    });
  }

  detachRunsForAgentSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    agentSessionGeneration: number;
    activeNativeSessionIds: readonly string[];
  }): number {
    const keepNativeSessions = [...new Set(input.activeNativeSessionIds)].sort();
    return this.db.transaction(() => {
      const sessionPlaceholders = keepNativeSessions.map(() => '?').join(', ');
      const keepPredicate =
        keepNativeSessions.length === 0
          ? '0'
          : `connector_installation_id = ? AND agent_session_generation = ?
           AND native_session_id IN (${sessionPlaceholders})`;
      const parameters =
        keepNativeSessions.length === 0
          ? [input.agentRegistrationId]
          : [input.agentRegistrationId, input.connectorInstallationId, input.agentSessionGeneration, ...keepNativeSessions];
      return this.db.run(
        `UPDATE ar_run_coordination_records
         SET observability = 'UNOBSERVABLE', revision = revision + 1
         WHERE agent_registration_id = ? AND state = 'OPEN' AND observability = 'OBSERVABLE'
           AND NOT (${keepPredicate})`,
        ...parameters,
      ).changes;
    });
  }

  findDeliveryByExposureId(exposureId: string): ContextDeliveryResult | null {
    const row = this.db.get<{
      exposure_id: string;
      run_id: string;
      outcome: string | null;
      detail_code: string | null;
      context_pack_identity: string | null;
      duration_ms: number | null;
      handoff: string;
    }>(
      `SELECT exposure_id, run_id, outcome, detail_code, context_pack_identity, duration_ms, handoff
       FROM ar_context_delivery_results WHERE exposure_id = ? AND status = 'SETTLED'`,
      exposureId,
    );
    if (row === undefined || row.outcome === null || row.duration_ms === null) return null;
    return parseDeliveryResult({
      exposureId: row.exposure_id,
      runId: row.run_id,
      outcome: row.outcome,
      detailCode: row.detail_code,
      contextPackIdentity: row.context_pack_identity,
      durationMs: row.duration_ms,
      handoff: row.handoff,
    });
  }

  exposureAuthorization(exposureId: string) {
    return readExposureAuthorization(this.db, exposureId);
  }

  linkSourceFact(input: {
    kind: 'SOURCE_TURN' | 'SOURCE_RESULT';
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string;
    sourceId: string;
    sourceRevisionId: string;
    evidenceSpanId: string;
  }): boolean {
    return this.db.transaction(() => {
      const runKey = nativeRunKey({ restoreEpoch: this.currentRestoreEpoch(), ...input });
      const run = this.findRunByKey(runKey);
      if (run === null) return false;
      const linkId = `source:${input.kind}:${input.sourceRevisionId}`;
      const inserted = this.db.run(
        `INSERT OR IGNORE INTO ar_run_fact_links (
           link_id, run_id, exposure_id, kind, source_id, source_revision_id,
           evidence_span_id, native_session_id, native_turn_id, created_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        linkId,
        run.runId,
        input.kind,
        input.sourceId,
        input.sourceRevisionId,
        input.evidenceSpanId,
        input.nativeSessionId,
        input.nativeTurnId,
        Date.now(),
      );
      if (inserted.changes === 1) {
        this.db.run('UPDATE ar_run_coordination_records SET revision = revision + 1 WHERE run_id = ?', run.runId);
      }
      return inserted.changes === 1;
    });
  }

  observeRunBoundary(
    input: {
      agentRegistrationId: string;
      connectorInstallationId: string;
      agentSessionGeneration: number;
      nativeSessionId: string;
      nativeTurnId: string;
      eventId: string;
      boundary: 'TERMINAL' | 'CONTINUATION_REQUESTED' | 'UNKNOWN';
      observedAtMs: number;
    },
    runIsDeleted: (runKey: string) => boolean = () => false,
  ): { record: RunCoordinationRecord; changed: boolean } | null {
    return this.db.transaction(() => {
      const runKey = nativeRunKey({ restoreEpoch: this.currentRestoreEpoch(), ...input });
      if (runIsDeleted(runKey)) return null;
      const run = this.findRunByKey(runKey);
      if (run === null) return null;
      if (input.boundary === 'TERMINAL') {
        const changed = this.db.run(
          `UPDATE ar_run_coordination_records
           SET stop_event_id = COALESCE(stop_event_id, ?), terminal_event_id = ?,
               stop_observed_at_ms = COALESCE(stop_observed_at_ms, ?),
               state = 'ENDED', close_reason = CASE WHEN state = 'OPEN' THEN 'NATIVE_TURN_END' ELSE close_reason END,
               closed_at_ms = COALESCE(closed_at_ms, ?),
               agent_session_generation = ?, revision = revision + 1, last_observed_at_ms = ?
           WHERE run_id = ? AND terminal_event_id IS NULL`,
          input.eventId,
          input.eventId,
          input.observedAtMs,
          input.observedAtMs,
          input.agentSessionGeneration,
          input.observedAtMs,
          run.runId,
        ).changes;
        return { record: this.findRunById(run.runId)!, changed: changed === 1 };
      }
      const changed = this.db.run(
        `UPDATE ar_run_coordination_records
         SET stop_event_id = ?, stop_observed_at_ms = COALESCE(stop_observed_at_ms, ?),
             agent_session_generation = ?, revision = revision + 1, last_observed_at_ms = ?
         WHERE run_id = ? AND stop_event_id IS NULL`,
        input.eventId,
        input.observedAtMs,
        input.agentSessionGeneration,
        input.observedAtMs,
        run.runId,
      ).changes;
      return { record: this.findRunById(run.runId)!, changed: changed === 1 };
    });
  }

  reportContextHandoff(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string;
    runId: string;
    exposureId: string;
    reportId: string;
    handoff: 'REPORTED' | 'FAILED';
    observedAtMs: number;
  }): {
    outcome: 'RECORDED' | 'ALREADY_RECORDED' | 'REPORT_CONFLICT' | 'RUN_NOT_FOUND' | 'EXPOSURE_NOT_FOUND' | 'NOT_APPLICABLE';
    handoff: ContextDeliveryResult['handoff'] | null;
  } {
    return this.db.transaction(() => {
      const runKey = nativeRunKey({ restoreEpoch: this.currentRestoreEpoch(), ...input });
      const run = this.findRunByKey(runKey);
      if (run === null || run.runId !== input.runId) return { outcome: 'RUN_NOT_FOUND', handoff: null };
      const row = this.db.get<{
        outcome: string | null;
        handoff: ContextDeliveryResult['handoff'];
        handoff_success_report_id: string | null;
        handoff_failure_report_id: string | null;
      }>(
        `SELECT outcome, handoff, handoff_success_report_id, handoff_failure_report_id
         FROM ar_context_delivery_results WHERE exposure_id = ? AND run_id = ? AND status = 'SETTLED'`,
        input.exposureId,
        input.runId,
      );
      if (row === undefined) return { outcome: 'EXPOSURE_NOT_FOUND', handoff: null };
      if (row.outcome !== 'PREPARED') return { outcome: 'NOT_APPLICABLE', handoff: row.handoff };
      if (
        (row.handoff_success_report_id === input.reportId && input.handoff === 'FAILED') ||
        (row.handoff_failure_report_id === input.reportId && input.handoff === 'REPORTED')
      ) {
        return { outcome: 'REPORT_CONFLICT', handoff: row.handoff };
      }
      const column = input.handoff === 'REPORTED' ? 'handoff_success_report_id' : 'handoff_failure_report_id';
      const timestampColumn = input.handoff === 'REPORTED' ? 'handoff_success_at_ms' : 'handoff_failure_at_ms';
      if ((input.handoff === 'REPORTED' ? row.handoff_success_report_id : row.handoff_failure_report_id) !== null) {
        return { outcome: 'ALREADY_RECORDED', handoff: row.handoff };
      }
      this.db.run(
        `UPDATE ar_context_delivery_results
         SET ${column} = ?, ${timestampColumn} = ?,
             handoff = CASE WHEN ? = 'REPORTED' OR handoff = 'REPORTED' THEN 'REPORTED' ELSE 'FAILED' END
         WHERE exposure_id = ? AND run_id = ?`,
        input.reportId,
        input.observedAtMs,
        input.handoff,
        input.exposureId,
        input.runId,
      );
      this.db.run('UPDATE ar_run_coordination_records SET revision = revision + 1 WHERE run_id = ?', input.runId);
      return { outcome: 'RECORDED', handoff: this.findDeliveryByExposureId(input.exposureId)!.handoff };
    });
  }
}
