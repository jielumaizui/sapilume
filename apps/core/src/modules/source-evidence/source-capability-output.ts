import { randomUUID } from 'node:crypto';
import type { ProblemSourceRef } from '../cognition/problem-thread.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt, sourceDigest, stableOriginKey, sourceTextLineCount } from './source-evidence-values.js';

export interface CapabilityOutputReceipt extends ProblemSourceRef {
  readonly executionId: string;
  readonly nodeId: number;
  readonly methodVersion: string;
  readonly methodDigest: string;
  readonly inputCutDigest: string;
  readonly inputRefs: readonly ProblemSourceRef[];
  readonly createdAtMs: number;
}
export interface CapabilityOutputReceiptPort {
  find(executionId: string, nodeId: number): CapabilityOutputReceipt | null;
  insert(receipt: CapabilityOutputReceipt): void;
}

/** Generated analysis is a Source with honest role and exact derivation refs. */
export class SourceCapabilityOutput {
  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly receipts: CapabilityOutputReceiptPort,
  ) {}

  record(
    input: Omit<CapabilityOutputReceipt, keyof ProblemSourceRef | 'createdAtMs'> & {
      readonly userId: string;
      readonly outputKind?: 'OBSERVATION' | 'RESULT';
      readonly text: string;
      readonly permissionGeneration: number;
      readonly deletionGeneration: number;
    },
  ): CapabilityOutputReceipt {
    const previous = this.receipts.find(input.executionId, input.nodeId);
    if (previous !== null) return previous;
    const payload = Buffer.from(input.text, 'utf8');
    if (payload.length < 1 || payload.length > 1024 * 1024 || input.inputRefs.length < 1 || input.inputRefs.length > 64) {
      throw new SourceEvidenceStateCorrupt();
    }
    const nowMs = Date.now();
    const source = this.repository.insertSource({
      conversationCaptureGeneration: 0,
      sourceId: randomUUID(),
      userId: input.userId,
      sourceKind: 'CAPABILITY_OUTPUT',
      stableOriginKey: stableOriginKey('CAPABILITY_OUTPUT', [input.executionId, String(input.nodeId)]),
      originAgentId: null,
      connectorInstallationId: null,
      nativeSessionId: null,
      organization: {
        displayName: input.outputKind === 'OBSERVATION' ? 'Analysis observation question' : 'Generated problem analysis',
        observedPathHint: null,
      },
    });
    const contentId = this.repository.insertContentObject(sourceDigest(payload), payload);
    const revision = this.repository.insertRevision({
      sourceId: source.sourceId,
      parentSourceRevisionId: null,
      revisionSeq: 1,
      revisionKind: 'CAPABILITY_OUTPUT_V1',
      completeness: 'COMPLETE',
      origin: 'LIVE',
      contentId,
      cwdHint: null,
      nativeTurnId: null,
      permissionGeneration: input.permissionGeneration,
      deletionGenerationObserved: input.deletionGeneration,
      occurredAtMs: nowMs,
      capturedAtMs: nowMs,
      committedAtMs: nowMs,
    });
    const evidence = this.repository.insertEvidence({
      sourceRevisionId: revision.sourceRevisionId,
      role: 'AGENT_GENERATED',
      fragmentOrdinal: 0,
      agentRegistrationId: null,
      createdAtMs: nowMs,
    });
    const span = this.repository.insertEvidenceSpans([
      {
        evidenceId: evidence.evidenceId,
        startUtf8Byte: 0,
        endUtf8Byte: payload.length,
        quoteSha256: sourceDigest(payload),
        lineStart: 1,
        lineEnd: sourceTextLineCount(input.text),
        createdAtMs: nowMs,
      },
    ])[0];
    if (span === undefined) throw new SourceEvidenceStateCorrupt();
    const lineage = new Map(
      input.inputRefs.map(({ sourceId, sourceRevisionId, evidenceSpanId }) => [evidenceSpanId, { sourceId, sourceRevisionId, evidenceSpanId }]),
    );
    for (const ref of input.inputRefs) {
      for (const ancestor of this.repository.capabilityOutputInputRefs(ref.sourceId)) lineage.set(ancestor.evidenceSpanId, ancestor);
    }
    if (lineage.size > 64) throw new SourceEvidenceStateCorrupt();
    const receipt: CapabilityOutputReceipt = {
      sourceId: source.sourceId,
      sourceRevisionId: revision.sourceRevisionId,
      evidenceSpanId: span.evidenceSpanId,
      executionId: input.executionId,
      nodeId: input.nodeId,
      methodVersion: input.methodVersion,
      methodDigest: input.methodDigest,
      inputCutDigest: input.inputCutDigest,
      inputRefs: [...lineage.values()],
      createdAtMs: nowMs,
    };
    this.receipts.insert(receipt);
    return receipt;
  }
}
