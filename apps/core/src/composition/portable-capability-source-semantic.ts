import { z } from 'zod';
import { ProblemSourceRefSchema } from '../modules/cognition/problem-thread.js';
import type { PortableCapabilityProvenance } from '../modules/source-evidence/portable-export-contract.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { invalid } from './portable-archive-semantic-base.js';
const MAX_METHOD_VERSION_LENGTH = 128;
const MAX_INPUT_REFS_JSON_BYTES = 16384;
// SCJ1: refs + worst-case UTF-16 escaping + 64 digest bytes + the three-field object syntax.
export const MAX_PORTABLE_CAPABILITY_PROVENANCE_BYTES = MAX_INPUT_REFS_JSON_BYTES + MAX_METHOD_VERSION_LENGTH * 6 + 64 + 51;
const schema = z
  .object({
    methodVersion: z.string().min(1).max(MAX_METHOD_VERSION_LENGTH),
    methodDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    inputRefs: z.array(ProblemSourceRefSchema).min(1).max(64),
  })
  .strict();
export function parsePortableCapabilityProvenance(raw: unknown): PortableCapabilityProvenance {
  const parsed = schema.safeParse(raw);
  if (
    !parsed.success ||
    Buffer.byteLength(JSON.stringify(parsed.data.inputRefs), 'utf8') > MAX_INPUT_REFS_JSON_BYTES ||
    new Set(parsed.data.inputRefs.map((ref) => canonicalJsonScj1(ref))).size !== parsed.data.inputRefs.length
  )
    invalid();
  return parsed.data;
}

interface Lookup<T> {
  get(key: string): T | undefined;
}
export function validatePortableCapabilityRelationships(input: {
  readonly capabilities: Iterable<readonly [string, PortableCapabilityProvenance]> & Lookup<PortableCapabilityProvenance>;
  readonly sources: Lookup<{ lifecycleState: string }>;
  readonly revisions: Lookup<{ sourceId: string; contentId: string | null }>;
  readonly evidenceSpans: Lookup<string>;
  readonly evidence: Lookup<{ sourceRevisionId: string }>;
  readonly contentMetadata: Lookup<{ hasPayload: boolean }>;
}): void {
  for (const [sourceId, provenance] of input.capabilities) {
    const ownSource = input.sources.get(sourceId)!;
    const keys = new Set(provenance.inputRefs.map((ref) => canonicalJsonScj1(ref)));
    for (const ref of provenance.inputRefs) {
      const source = input.sources.get(ref.sourceId);
      const revision = input.revisions.get(ref.sourceRevisionId);
      const evidenceId = input.evidenceSpans.get(ref.evidenceSpanId);
      if (
        ref.sourceId === sourceId ||
        source === undefined ||
        revision?.sourceId !== ref.sourceId ||
        evidenceId === undefined ||
        input.evidence.get(evidenceId)?.sourceRevisionId !== ref.sourceRevisionId ||
        (ownSource.lifecycleState === 'ACTIVE' &&
          (source.lifecycleState !== 'ACTIVE' || revision.contentId === null || input.contentMetadata.get(revision.contentId)?.hasPayload !== true))
      )
        invalid();
      for (const ancestor of input.capabilities.get(ref.sourceId)?.inputRefs ?? []) {
        if (!keys.has(canonicalJsonScj1(ancestor))) invalid();
      }
    }
  }
}
