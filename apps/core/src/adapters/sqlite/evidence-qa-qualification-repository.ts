import type {
  EvidenceAnswerRetrievalMode,
  EvidenceQaQualificationReceipt,
  EvidenceQaQualificationRepository,
} from '../../modules/context/evidence-answer-contract.js';
import { EvidenceQaQualificationReceiptSchema } from '../../modules/context/evidence-answer-contract.js';
import type { SqliteDatabase } from './database.js';

interface QualificationRow {
  qualification_id: string;
  binding_digest: string;
  retrieval_mode: EvidenceAnswerRetrievalMode;
  profile_id: string;
  profile_generation: number;
  model_id: string;
  model_identity_kind: EvidenceQaQualificationReceipt['modelIdentityKind'];
  provider_fingerprint: string | null;
  benchmark_version: EvidenceQaQualificationReceipt['benchmarkVersion'];
  benchmark_digest: string;
  benchmark_threshold_permille: EvidenceQaQualificationReceipt['benchmarkThresholdPermille'];
  benchmark_case_count: number;
  benchmark_passed_count: number;
  qualified_at_ms: number;
  expires_at_ms: number | null;
}

/** Context's content-free qualification receipt store. Rows are immutable;
 * currentness is decided against the live binding before every answer. */
export class SqliteEvidenceQaQualificationRepository implements EvidenceQaQualificationRepository {
  constructor(private readonly db: SqliteDatabase) {}

  save(receipts: readonly EvidenceQaQualificationReceipt[]): void {
    if (receipts.length === 0) return;
    const validated = receipts.map((receipt) => EvidenceQaQualificationReceiptSchema.parse(receipt));
    this.db.transaction(() => {
      for (const receipt of validated) {
        this.db.run(
          `INSERT INTO ct_evidence_qa_qualifications (
             qualification_id, binding_digest, retrieval_mode, profile_id,
             profile_generation, model_id, model_identity_kind, provider_fingerprint,
             benchmark_version, benchmark_digest, benchmark_threshold_permille,
             benchmark_case_count, benchmark_passed_count, qualified_at_ms, expires_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          receipt.qualificationId,
          receipt.bindingDigest,
          receipt.retrievalMode,
          receipt.profileId,
          receipt.profileGeneration,
          receipt.modelId,
          receipt.modelIdentityKind,
          receipt.providerFingerprint,
          receipt.benchmarkVersion,
          receipt.benchmarkDigest,
          receipt.benchmarkThresholdPermille,
          receipt.benchmarkCaseCount,
          receipt.benchmarkPassedCount,
          receipt.qualifiedAtMs,
          receipt.expiresAtMs,
        );
      }
    });
  }

  latest(bindingDigest: string, retrievalMode: EvidenceAnswerRetrievalMode): EvidenceQaQualificationReceipt | null {
    const row = this.db.get<QualificationRow>(
      `SELECT qualification_id, binding_digest, retrieval_mode, profile_id,
              profile_generation, model_id, model_identity_kind, provider_fingerprint,
              benchmark_version, benchmark_digest, benchmark_threshold_permille,
              benchmark_case_count, benchmark_passed_count, qualified_at_ms, expires_at_ms
       FROM ct_evidence_qa_qualifications
       WHERE binding_digest = ? AND retrieval_mode = ?
       ORDER BY qualification_sequence DESC LIMIT 1`,
      bindingDigest,
      retrievalMode,
    );
    return row === undefined
      ? null
      : EvidenceQaQualificationReceiptSchema.parse({
          qualificationId: row.qualification_id,
          bindingDigest: row.binding_digest,
          retrievalMode: row.retrieval_mode,
          profileId: row.profile_id,
          profileGeneration: row.profile_generation,
          modelId: row.model_id,
          modelIdentityKind: row.model_identity_kind,
          providerFingerprint: row.provider_fingerprint,
          benchmarkVersion: row.benchmark_version,
          benchmarkDigest: row.benchmark_digest,
          benchmarkThresholdPermille: row.benchmark_threshold_permille,
          benchmarkCaseCount: row.benchmark_case_count,
          benchmarkPassedCount: row.benchmark_passed_count,
          qualifiedAtMs: row.qualified_at_ms,
          expiresAtMs: row.expires_at_ms,
        });
  }
}
