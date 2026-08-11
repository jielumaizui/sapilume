import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import {
  TemporalValiditySchema,
  type TemporalValidity,
} from '../../modules/cognition/cognition-domain-contract.js';

export function temporalColumns(value: TemporalValidity): {
  readonly kind: TemporalValidity['kind'];
  readonly effectiveFromMs: number | null;
  readonly expiresAtMs: number | null;
} {
  const parsed = TemporalValiditySchema.safeParse(value);
  if (!parsed.success) throw new CognitionStateCorrupt();
  switch (parsed.data.kind) {
    case 'STANDING':
      return { kind: parsed.data.kind, effectiveFromMs: null, expiresAtMs: null };
    case 'EFFECTIVE_FROM':
      return { kind: parsed.data.kind, effectiveFromMs: parsed.data.effectiveFromMs, expiresAtMs: null };
    case 'EXPIRES_AT':
      return { kind: parsed.data.kind, effectiveFromMs: null, expiresAtMs: parsed.data.expiresAtMs };
    case 'EFFECTIVE_DURING':
      return {
        kind: parsed.data.kind,
        effectiveFromMs: parsed.data.effectiveFromMs,
        expiresAtMs: parsed.data.expiresAtMs,
      };
  }
}

export function temporalValidityFromRow(
  temporalValidity: string,
  effectiveFromMs: number | null,
  expiresAtMs: number | null,
): TemporalValidity {
  const raw: unknown =
    temporalValidity === 'STANDING'
      ? { kind: temporalValidity }
      : temporalValidity === 'EFFECTIVE_FROM'
        ? { kind: temporalValidity, effectiveFromMs }
        : temporalValidity === 'EXPIRES_AT'
          ? { kind: temporalValidity, expiresAtMs }
          : temporalValidity === 'EFFECTIVE_DURING'
            ? { kind: temporalValidity, effectiveFromMs, expiresAtMs }
            : { kind: temporalValidity };
  const parsed = TemporalValiditySchema.safeParse(raw);
  if (!parsed.success) throw new CognitionStateCorrupt();
  return parsed.data;
}
