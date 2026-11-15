import { parseCapabilityBuildResult } from '../modules/evolution/capability-build-model.js';
import { capabilityApplicabilityDescription, type HistoricalCapabilityRevision } from '../modules/evolution/capability-revision.js';
import { canonicalJson } from '../support/canonical-json.js';
import { syntheticCapabilityBuild } from './capability-learning-http-fixture.js';

/** Construct guard-free historical fixtures and independently count their original business bytes. */
export function capabilitySpecificationBusinessProjection<T extends { applicability: HistoricalCapabilityRevision['specification']['applicability'] }>(
  spec: T,
) {
  return { ...spec, applicability: capabilityApplicabilityDescription(spec.applicability) };
}

/** Synthetic legal four-program/twelve-node candidate at both independent byte limits. */
export function syntheticFullCapacityBuild() {
  const built = syntheticCapabilityBuild();
  const spec = built.specification;
  spec.programs = Array.from({ length: 4 }, (_, index) => ({
    programId: `capacity_${index}`,
    abi: 'JSON_PURE_V1',
    sourceUtf8:
      index === 0
        ? 'function transform(input){return input.evidence?{count:input.evidence.length,aliases:input.evidence.map(e=>e.alias)}:input;}'
        : 'function transform(input){return input;}',
  }));
  spec.workflow = [
    { nodeId: 1, kind: 'read_evidence', next: 2 },
    ...Array.from({ length: 10 }, (_, index) => ({
      nodeId: index + 2,
      kind: 'compute',
      programId: `capacity_${index % 4}`,
      input: { nodeId: index + 1 },
      outputSchemaJson: spec.outputSchemaJson,
      next: index + 3,
    })),
    { nodeId: 12, kind: 'emit_result', input: { nodeId: 11 }, next: null },
  ];
  const parse = () => {
    const result = parseCapabilityBuildResult(built);
    if (result.kind !== 'BUILT') throw new Error('Expected fixture capability');
    return result.specification;
  };
  const businessBytes = () => Buffer.byteLength(canonicalJson(capabilitySpecificationBusinessProjection(parse())));
  const padding = 256 * 1024 - businessBytes(),
    first = 128 * 1024 - Buffer.byteLength(spec.programs[0]!.sourceUtf8);
  spec.programs[0]!.sourceUtf8 += ' '.repeat(first);
  spec.programs[1]!.sourceUtf8 += ' '.repeat(padding - first);
  const increment = Buffer.byteLength(canonicalJson(parse())) - businessBytes();
  spec.applicability.guard = { ...spec.applicability.guard, sourceUtf8: spec.applicability.guard.sourceUtf8 + ' '.repeat(32 * 1024 - increment) };
  return built;
}
