import { z } from 'zod';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type { DistillationStateRecord } from '../../modules/cognition/cognition-persistence-contract.js';
import type { SqliteDatabase } from './database.js';

const DistillationStateSchema = z
  .object({
    subjectKey: z.string().min(1),
    subjectKind: z.enum(['CONVERSATION_STREAM', 'FILE_DISTILLATION']),
    agentRegistrationId: z.string().min(1).nullable(),
    connectorInstallationId: z.string().min(1).nullable(),
    nativeSessionId: z.string().min(1).nullable(),
    sourceRevisionId: z.string().min(1).nullable(),
    contiguousCoveredThroughSeq: z.number().int().nonnegative(),
    partialCoveredThroughOrdinal: z.number().int().nonnegative(),
    openTailRevisionId: z.string().min(1).nullable(),
    lastCoveredTurnSourceId: z.string().min(1).nullable(),
    processorVersion: z.string().min(1),
  })
  .strict();

/** The single durable coverage-cursor row; episode/window facts remain separate immutable records. */
export class CognitionDistillationStateRepository {
  constructor(private readonly db: SqliteDatabase) {}

  ensure(input: {
    readonly subjectKey: string;
    readonly subjectKind: 'CONVERSATION_STREAM' | 'FILE_DISTILLATION';
    readonly agentRegistrationId: string | null;
    readonly connectorInstallationId: string | null;
    readonly nativeSessionId: string | null;
    readonly sourceRevisionId: string | null;
    readonly processorVersion: string;
    readonly nowMs: number;
  }): DistillationStateRecord {
    this.db.run(
      `INSERT OR IGNORE INTO cg_distillation_states
         (subject_key, subject_kind, agent_registration_id, connector_installation_id,
          native_session_id, source_revision_id, processor_version, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.subjectKey,
      input.subjectKind,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.sourceRevisionId,
      input.processorVersion,
      input.nowMs,
      input.nowMs,
    );
    const state = this.get(input.subjectKey);
    if (state === null) throw new CognitionStateCorrupt();
    return state;
  }

  get(subjectKey: string): DistillationStateRecord | null {
    const row = this.db.get<Record<string, string | number | null>>('SELECT * FROM cg_distillation_states WHERE subject_key = ?', subjectKey);
    if (row === undefined) return null;
    const parsed = DistillationStateSchema.safeParse({
      subjectKey: row['subject_key'],
      subjectKind: row['subject_kind'],
      agentRegistrationId: row['agent_registration_id'],
      connectorInstallationId: row['connector_installation_id'],
      nativeSessionId: row['native_session_id'],
      sourceRevisionId: row['source_revision_id'],
      contiguousCoveredThroughSeq: row['contiguous_covered_through_seq'],
      partialCoveredThroughOrdinal: row['partial_covered_through_ordinal'],
      openTailRevisionId: row['open_tail_revision_id'],
      lastCoveredTurnSourceId: row['last_covered_turn_source_id'],
      processorVersion: row['processor_version'],
    });
    if (!parsed.success) throw new CognitionStateCorrupt();
    return parsed.data;
  }

  update(
    subjectKey: string,
    patch: {
      readonly contiguousCoveredThroughSeq?: number | undefined;
      readonly partialCoveredThroughOrdinal?: number | undefined;
      readonly openTailRevisionId?: string | null | undefined;
      readonly lastCoveredTurnSourceId?: string | null | undefined;
    },
    updatedAtMs: number,
  ): void {
    const assignments = ['updated_at_ms = ?'];
    const parameters: Array<string | number | null> = [updatedAtMs];
    const push = (column: string, value: string | number | null | undefined): void => {
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        parameters.push(value);
      }
    };
    push('contiguous_covered_through_seq', patch.contiguousCoveredThroughSeq);
    push('partial_covered_through_ordinal', patch.partialCoveredThroughOrdinal);
    push('open_tail_revision_id', patch.openTailRevisionId);
    push('last_covered_turn_source_id', patch.lastCoveredTurnSourceId);
    if (this.db.run(`UPDATE cg_distillation_states SET ${assignments.join(', ')} WHERE subject_key = ?`, ...parameters, subjectKey).changes !== 1)
      throw new CognitionStateCorrupt();
  }
}
