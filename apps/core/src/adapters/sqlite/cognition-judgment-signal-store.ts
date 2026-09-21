import { randomUUID } from 'node:crypto';
import type { JudgmentFeedbackInterpretation, JudgmentSignalKind } from '../../modules/cognition/judgment-signal.js';
import type { SqliteDatabase } from './database.js';

export const JUDGMENT_SIGNAL_INTERPRETATION_VERSION = 'p5-exact-cue-v1';

export interface StoredJudgmentSignal {
  readonly signalId: string;
  readonly referenceId: string;
  readonly userEvidenceSpanId: string;
  readonly targetRevisionId: string;
  readonly presentationPackId: string | null;
  readonly explicitness: 'DIRECT' | 'REFERENTIAL';
  readonly kind: JudgmentSignalKind;
}

export interface StoredUserReferenceFact {
  readonly referenceId: string;
  readonly userEvidenceSpanId: string;
  readonly targetRevisionId: string;
  readonly presentationPackId: string | null;
  readonly explicitness: 'DIRECT' | 'REFERENTIAL';
}

export interface StoredJudgmentFeedback {
  readonly reference: StoredUserReferenceFact;
  readonly signals: readonly StoredJudgmentSignal[];
}

interface ReferenceRow {
  reference_id: string;
  user_evidence_span_id: string;
  target_revision_id: string;
  presentation_pack_id: string | null;
  explicitness: 'DIRECT' | 'REFERENTIAL';
}

interface SignalRow {
  signal_id: string;
  reference_id: string;
  user_evidence_span_id: string;
  target_revision_id: string;
  presentation_pack_id: string | null;
  explicitness: 'DIRECT' | 'REFERENTIAL';
  kind: JudgmentSignalKind;
}

/** Device-local Cognition adapter; SourceEvidence remains the sole body owner. */
export class SqliteCognitionJudgmentSignalStore {
  constructor(private readonly db: SqliteDatabase) {}

  record(userEvidenceSpanId: string, interpretation: JudgmentFeedbackInterpretation, createdAtMs: number): StoredJudgmentFeedback {
    const reference = this.db.get<{ reference_id: string }>(
      `SELECT reference_id FROM cg_user_reference_facts
       WHERE user_evidence_span_id = ? AND target_revision_id = ?
         AND presentation_pack_id IS ? AND interpretation_version = ?`,
      userEvidenceSpanId,
      interpretation.revisionId,
      interpretation.packId,
      JUDGMENT_SIGNAL_INTERPRETATION_VERSION,
    );
    const referenceId = reference?.reference_id ?? randomUUID();
    if (reference === undefined) {
      this.db.run(
        `INSERT INTO cg_user_reference_facts
         (reference_id, user_evidence_span_id, target_revision_id, presentation_pack_id,
          explicitness, interpretation_version, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        referenceId,
        userEvidenceSpanId,
        interpretation.revisionId,
        interpretation.packId,
        interpretation.explicitness,
        JUDGMENT_SIGNAL_INTERPRETATION_VERSION,
        createdAtMs,
      );
    }
    const signals = interpretation.kinds.map((kind) => {
      const prior = this.db.get<{ signal_id: string; reference_id: string }>(
        `SELECT signal_id, reference_id FROM cg_judgment_signals
         WHERE user_evidence_span_id = ? AND target_revision_id = ? AND kind = ? AND interpretation_version = ?`,
        userEvidenceSpanId,
        interpretation.revisionId,
        kind,
        JUDGMENT_SIGNAL_INTERPRETATION_VERSION,
      );
      if (prior !== undefined && prior.reference_id !== referenceId) throw new Error('JUDGMENT_SIGNAL_ATTRIBUTION_CONFLICT');
      const signalId = prior?.signal_id ?? randomUUID();
      if (prior === undefined) {
        this.db.run(
          `INSERT INTO cg_judgment_signals
           (signal_id, user_evidence_span_id, target_revision_id, reference_id,
            kind, interpretation_version, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          signalId,
          userEvidenceSpanId,
          interpretation.revisionId,
          referenceId,
          kind,
          JUDGMENT_SIGNAL_INTERPRETATION_VERSION,
          createdAtMs,
        );
      }
      return {
        signalId,
        referenceId,
        userEvidenceSpanId,
        targetRevisionId: interpretation.revisionId,
        presentationPackId: interpretation.packId,
        explicitness: interpretation.explicitness,
        kind,
      };
    });
    return {
      reference: {
        referenceId,
        userEvidenceSpanId,
        targetRevisionId: interpretation.revisionId,
        presentationPackId: interpretation.packId,
        explicitness: interpretation.explicitness,
      },
      signals,
    };
  }

  referencesForEvidenceSpan(userEvidenceSpanId: string): readonly StoredUserReferenceFact[] {
    return this.db
      .all<ReferenceRow>(
        `SELECT reference_id, user_evidence_span_id, target_revision_id, presentation_pack_id, explicitness
         FROM cg_user_reference_facts WHERE user_evidence_span_id = ? ORDER BY reference_id`,
        userEvidenceSpanId,
      )
      .map((row) => ({
        referenceId: row.reference_id,
        userEvidenceSpanId: row.user_evidence_span_id,
        targetRevisionId: row.target_revision_id,
        presentationPackId: row.presentation_pack_id,
        explicitness: row.explicitness,
      }));
  }

  signalsForEvidenceSpan(userEvidenceSpanId: string): readonly StoredJudgmentSignal[] {
    return this.db
      .all<SignalRow>(
        `SELECT signal.signal_id, signal.reference_id, signal.user_evidence_span_id,
                signal.target_revision_id, reference.presentation_pack_id,
                reference.explicitness, signal.kind
         FROM cg_judgment_signals AS signal
         JOIN cg_user_reference_facts AS reference ON reference.reference_id = signal.reference_id
         WHERE signal.user_evidence_span_id = ? ORDER BY signal.signal_id`,
        userEvidenceSpanId,
      )
      .map((row) => ({
        signalId: row.signal_id,
        referenceId: row.reference_id,
        userEvidenceSpanId: row.user_evidence_span_id,
        targetRevisionId: row.target_revision_id,
        presentationPackId: row.presentation_pack_id,
        explicitness: row.explicitness,
        kind: row.kind,
      }));
  }

  presentationSignals(targetRevisionId: string): readonly { evidenceSpanId: string; kind: 'AFFIRMS_STANDARD' | 'REJECTS_STANDARD' }[] {
    return this.db
      .all<{ user_evidence_span_id: string; kind: 'AFFIRMS_STANDARD' | 'REJECTS_STANDARD' }>(
        `SELECT user_evidence_span_id, kind FROM cg_judgment_signals
       WHERE target_revision_id = ? AND kind IN ('AFFIRMS_STANDARD', 'REJECTS_STANDARD')
       ORDER BY rowid DESC`,
        targetRevisionId,
      )
      .map((row) => ({ evidenceSpanId: row.user_evidence_span_id, kind: row.kind }));
  }

  laterChallenges(signalId: string): readonly { evidenceSpanId: string; targetRevisionId: string }[] {
    return this.db
      .all<{ user_evidence_span_id: string; target_revision_id: string }>(
        `SELECT later.user_evidence_span_id, later.target_revision_id
         FROM cg_judgment_signals AS original
       JOIN cg_revisions AS original_revision ON original_revision.cognitive_revision_id = original.target_revision_id
       JOIN cg_judgment_signals AS later
         ON later.rowid > original.rowid
       JOIN cg_revisions AS later_revision
         ON later_revision.cognitive_revision_id = later.target_revision_id
         AND later_revision.cognition_id = original_revision.cognition_id
       WHERE original.signal_id = ?
         AND later.kind IN ('REJECTS_STANDARD', 'NARROWS_APPLICABILITY', 'PROVIDES_COUNTEREXAMPLE')
       ORDER BY later.rowid`,
        signalId,
      )
      .map((row) => ({ evidenceSpanId: row.user_evidence_span_id, targetRevisionId: row.target_revision_id }));
  }
}
