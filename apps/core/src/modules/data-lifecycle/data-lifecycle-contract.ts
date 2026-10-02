import { z } from 'zod';

/** Every durable use of user-owned data. New kinds join with their first consumer. */
export const DataUseKindSchema = z.enum([
  'NEW_CONVERSATION_CAPTURE',
  'CONVERSATION_HISTORY_READ',
  'NEW_FILE_IMPORT',
  'MODEL_PROCESSING',
  'CONTEXT_DELIVERY',
  'DIRECTORY_SYNC',
  'USER_COMMAND_CAPTURE',
  'EVOLUTION_ANALYSIS',
  'EXTERNAL_SEARCH_QUERY',
  'EXTERNAL_PUBLIC_FETCH',
  'CAPABILITY_EXECUTION',
]);
export type DataUseKind = z.infer<typeof DataUseKindSchema>;
export const DATA_USE_KINDS = DataUseKindSchema.options;

// Model processing is remote-only (P2-02A): the LOCAL processing kind is
// deleted, and the schema zeroes any LOCAL-scoped grant row.
export const ProcessingLocationSchema = z.enum(['REMOTE']);
export type ProcessingLocation = z.infer<typeof ProcessingLocationSchema>;

export const DataUseRetentionPolicySchema = z.enum(['KEEP_UNTIL_USER_DELETES']);
export type DataUseRetentionPolicy = z.infer<typeof DataUseRetentionPolicySchema>;

/**
 * One grant-scope dimension. ANY is a named choice the caller makes explicitly;
 * it is never inferred from a null or omitted value.
 */
export type DataUseScopeDimension<V> = { readonly mode: 'ANY' } | { readonly mode: 'EXACT'; readonly value: V };

function dataUseDimensionSchema<Value extends z.ZodTypeAny>(value: Value) {
  return z.discriminatedUnion('mode', [z.object({ mode: z.literal('ANY') }).strict(), z.object({ mode: z.literal('EXACT'), value }).strict()]);
}

export const DATA_USE_DIMENSION_ANY = { mode: 'ANY' } as const;

/** The complete global scope a consumer asks DataLifecycle to authorize. */
export const DataUseScopeSchema = z
  .object({
    agent: dataUseDimensionSchema(z.string().min(1)),
    source: dataUseDimensionSchema(z.string().min(1)),
    operation: dataUseDimensionSchema(z.string().min(1)),
    processingLocation: dataUseDimensionSchema(ProcessingLocationSchema),
    provider: dataUseDimensionSchema(z.string().min(1)),
    profileGeneration: dataUseDimensionSchema(z.number().int().min(1)),
    binding: dataUseDimensionSchema(z.string().min(1)),
    modelRole: dataUseDimensionSchema(z.string().min(1)),
    modelPurpose: dataUseDimensionSchema(z.string().min(1)),
    destinationFingerprint: dataUseDimensionSchema(z.string().regex(/^sha256:[0-9a-f]{64}$/)),
  })
  .strict();
export type DataUseScope = z.infer<typeof DataUseScopeSchema>;

export function dataUseScopeAllAny(): DataUseScope {
  return {
    agent: DATA_USE_DIMENSION_ANY,
    source: DATA_USE_DIMENSION_ANY,
    operation: DATA_USE_DIMENSION_ANY,
    processingLocation: DATA_USE_DIMENSION_ANY,
    provider: DATA_USE_DIMENSION_ANY,
    profileGeneration: DATA_USE_DIMENSION_ANY,
    binding: DATA_USE_DIMENSION_ANY,
    modelRole: DATA_USE_DIMENSION_ANY,
    modelPurpose: DATA_USE_DIMENSION_ANY,
    destinationFingerprint: DATA_USE_DIMENSION_ANY,
  };
}

/** Lists the EXACT dimensions; every omitted dimension is explicitly ANY. */
export function exactDataUseScope(input: {
  agent?: string;
  source?: string;
  operation?: string;
  processingLocation?: ProcessingLocation;
  provider?: string;
  profileGeneration?: number;
  binding?: string;
  modelRole?: string;
  modelPurpose?: string;
  destinationFingerprint?: string;
}): DataUseScope {
  return {
    agent: input.agent === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.agent },
    source: input.source === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.source },
    operation: input.operation === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.operation },
    processingLocation: input.processingLocation === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.processingLocation },
    provider: input.provider === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.provider },
    profileGeneration: input.profileGeneration === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.profileGeneration },
    binding: input.binding === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.binding },
    modelRole: input.modelRole === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.modelRole },
    modelPurpose: input.modelPurpose === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.modelPurpose },
    destinationFingerprint: input.destinationFingerprint === undefined ? DATA_USE_DIMENSION_ANY : { mode: 'EXACT', value: input.destinationFingerprint },
  };
}

function dimensionCovers<V>(grant: DataUseScopeDimension<V>, request: DataUseScopeDimension<V>): boolean {
  return grant.mode === 'ANY' || (request.mode === 'EXACT' && grant.value === request.value);
}

/**
 * A grant covers a request when every dimension is ANY on the grant or matches
 * the request's EXACT value. CONTEXT_DELIVERY never inherits a wildcard Agent:
 * both sides must name the same receiving Agent registration.
 */
export function dataUseGrantCovers(useKind: DataUseKind, grantScope: DataUseScope, requestScope: DataUseScope): boolean {
  if (
    useKind === 'CONTEXT_DELIVERY' &&
    (grantScope.agent.mode !== 'EXACT' || requestScope.agent.mode !== 'EXACT' || grantScope.agent.value !== requestScope.agent.value)
  ) {
    return false;
  }
  if (
    (useKind === 'USER_COMMAND_CAPTURE' || useKind === 'CAPABILITY_EXECUTION') &&
    (grantScope.source.mode !== 'EXACT' ||
      requestScope.source.mode !== 'EXACT' ||
      grantScope.source.value !== requestScope.source.value ||
      grantScope.operation.mode !== 'EXACT' ||
      requestScope.operation.mode !== 'EXACT' ||
      grantScope.operation.value !== requestScope.operation.value)
  ) {
    return false;
  }
  if (
    useKind === 'EVOLUTION_ANALYSIS' &&
    (grantScope.operation.mode !== 'EXACT' || requestScope.operation.mode !== 'EXACT' || grantScope.operation.value !== requestScope.operation.value)
  ) {
    return false;
  }
  if (useKind === 'EXTERNAL_SEARCH_QUERY') {
    if (
      grantScope.operation.mode !== 'EXACT' ||
      requestScope.operation.mode !== 'EXACT' ||
      grantScope.operation.value !== 'EXTERNAL_EVIDENCE_SEARCH' ||
      requestScope.operation.value !== 'EXTERNAL_EVIDENCE_SEARCH' ||
      grantScope.provider.mode !== 'EXACT' ||
      requestScope.provider.mode !== 'EXACT' ||
      grantScope.profileGeneration.mode !== 'EXACT' ||
      requestScope.profileGeneration.mode !== 'EXACT' ||
      grantScope.binding.mode !== 'EXACT' ||
      requestScope.binding.mode !== 'EXACT' ||
      grantScope.binding.value !== 'PUBLIC_ABSTRACTED_GAP_V1' ||
      requestScope.binding.value !== 'PUBLIC_ABSTRACTED_GAP_V1' ||
      grantScope.destinationFingerprint.mode !== 'EXACT' ||
      requestScope.destinationFingerprint.mode !== 'EXACT'
    )
      return false;
  }
  if (useKind === 'EXTERNAL_PUBLIC_FETCH') {
    if (
      grantScope.operation.mode !== 'EXACT' ||
      requestScope.operation.mode !== 'EXACT' ||
      grantScope.operation.value !== 'EXTERNAL_EVIDENCE_FETCH' ||
      requestScope.operation.value !== 'EXTERNAL_EVIDENCE_FETCH' ||
      grantScope.binding.mode !== 'EXACT' ||
      requestScope.binding.mode !== 'EXACT' ||
      !['PUBLIC_HTTPS_SSRF_GUARDED', 'HOST_ALLOWLIST'].includes(grantScope.binding.value)
    )
      return false;
  }
  return (
    dimensionCovers(grantScope.agent, requestScope.agent) &&
    dimensionCovers(grantScope.source, requestScope.source) &&
    dimensionCovers(grantScope.operation, requestScope.operation) &&
    dimensionCovers(grantScope.processingLocation, requestScope.processingLocation) &&
    dimensionCovers(grantScope.provider, requestScope.provider) &&
    dimensionCovers(grantScope.profileGeneration, requestScope.profileGeneration) &&
    dimensionCovers(grantScope.binding, requestScope.binding) &&
    dimensionCovers(grantScope.modelRole, requestScope.modelRole) &&
    dimensionCovers(grantScope.modelPurpose, requestScope.modelPurpose) &&
    dimensionCovers(grantScope.destinationFingerprint, requestScope.destinationFingerprint)
  );
}

/** Fixed-key-order canonical JSON: the persisted scope_json form and identity input. */
export function canonicalDataUseScopeJson(scope: DataUseScope): string {
  return JSON.stringify({
    agent: scope.agent,
    source: scope.source,
    operation: scope.operation,
    processingLocation: scope.processingLocation,
    provider: scope.provider,
    profileGeneration: scope.profileGeneration,
    binding: scope.binding,
    modelRole: scope.modelRole,
    modelPurpose: scope.modelPurpose,
    destinationFingerprint: scope.destinationFingerprint,
  });
}

/** Reads one persisted scope_json payload back through the validating codec. */
export function parseDataUseScopeJson(scopeJson: string): DataUseScope {
  return DataUseScopeSchema.parse(JSON.parse(scopeJson));
}

export const DataUseGrantStateSchema = z.enum(['granted', 'revoked']);
export type DataUseGrantState = z.infer<typeof DataUseGrantStateSchema>;

export const DataUseGrantSchema = z
  .object({
    permissionId: z.string().min(1),
    useKind: DataUseKindSchema,
    userId: z.string().min(1),
    scope: DataUseScopeSchema,
    state: DataUseGrantStateSchema,
    generation: z.number().int().min(1),
    retentionPolicy: DataUseRetentionPolicySchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type DataUseGrant = z.infer<typeof DataUseGrantSchema>;

/** The durable eligibility question: one user, one kind, one explicit scope. */
export const DataEligibilityRequestSchema = z
  .object({
    useKind: DataUseKindSchema,
    userId: z.string().min(1),
    scope: DataUseScopeSchema,
  })
  .strict();
export type DataEligibilityRequest = z.infer<typeof DataEligibilityRequestSchema>;

export const GrantDataUseCommandSchema = z
  .object({
    useKind: DataUseKindSchema,
    userId: z.string().min(1),
    scope: DataUseScopeSchema.default(() => dataUseScopeAllAny()),
    retentionPolicy: DataUseRetentionPolicySchema.default('KEEP_UNTIL_USER_DELETES'),
  })
  .strict()
  .superRefine((command, context) => {
    if (command.useKind === 'CONTEXT_DELIVERY' && command.scope.agent.mode !== 'EXACT') {
      context.addIssue({
        code: 'custom',
        path: ['scope', 'agent'],
        message: 'context delivery requires one receiving Agent registration',
      });
    }
    if (
      command.useKind === 'USER_COMMAND_CAPTURE' &&
      (command.scope.source.mode !== 'EXACT' ||
        command.scope.operation.mode !== 'EXACT' ||
        Object.entries(command.scope).some(([key, value]) => key !== 'source' && key !== 'operation' && value.mode !== 'ANY'))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scope'],
        message: 'user command capture requires exactly one Source and one command operation',
      });
    }
    if (
      command.useKind === 'EVOLUTION_ANALYSIS' &&
      (command.scope.operation.mode !== 'EXACT' ||
        Object.entries(command.scope).some(([key, value]) => key !== 'operation' && key !== 'source' && key !== 'agent' && value.mode !== 'ANY'))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scope'],
        message: 'evolution analysis requires one exact programme and explicit Source and Agent ranges',
      });
    }
    if (
      command.useKind === 'EXTERNAL_SEARCH_QUERY' &&
      (command.scope.operation.mode !== 'EXACT' ||
        command.scope.operation.value !== 'EXTERNAL_EVIDENCE_SEARCH' ||
        command.scope.provider.mode !== 'EXACT' ||
        command.scope.provider.value !== 'TAVILY_SEARCH_V1' ||
        command.scope.profileGeneration.mode !== 'EXACT' ||
        command.scope.destinationFingerprint.mode !== 'EXACT' ||
        command.scope.binding.mode !== 'EXACT' ||
        command.scope.binding.value !== 'PUBLIC_ABSTRACTED_GAP_V1' ||
        Object.entries(command.scope).some(
          ([key, value]) => !['operation', 'provider', 'profileGeneration', 'destinationFingerprint', 'binding'].includes(key) && value.mode !== 'ANY',
        ))
    ) {
      context.addIssue({ code: 'custom', path: ['scope'], message: 'external search requires its exact provider destination and profile generation' });
    }
    if (
      command.useKind === 'EXTERNAL_PUBLIC_FETCH' &&
      (command.scope.operation.mode !== 'EXACT' ||
        command.scope.operation.value !== 'EXTERNAL_EVIDENCE_FETCH' ||
        command.scope.binding.mode !== 'EXACT' ||
        !['PUBLIC_HTTPS_SSRF_GUARDED', 'HOST_ALLOWLIST'].includes(command.scope.binding.value) ||
        Object.entries(command.scope).some(([key, value]) => !['operation', 'binding'].includes(key) && value.mode !== 'ANY'))
    ) {
      context.addIssue({ code: 'custom', path: ['scope'], message: 'external fetch requires one exact egress class' });
    }
    if (
      command.useKind === 'CONVERSATION_HISTORY_READ' &&
      (command.scope.agent.mode !== 'EXACT' || Object.entries(command.scope).some(([key, value]) => key !== 'agent' && value.mode !== 'ANY'))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scope'],
        message: 'conversation history read requires exactly one Agent and no implicit secondary scope',
      });
    }
    const exactRemoteModel =
      command.scope.processingLocation.mode === 'EXACT' &&
      command.scope.provider.mode === 'EXACT' &&
      command.scope.profileGeneration.mode === 'EXACT' &&
      command.scope.modelRole.mode === 'EXACT' &&
      command.scope.modelPurpose.mode === 'EXACT' &&
      command.scope.destinationFingerprint.mode === 'EXACT';
    if (command.useKind === 'MODEL_PROCESSING' && !exactRemoteModel) {
      context.addIssue({
        code: 'custom',
        path: ['scope'],
        message: 'model processing requires exact role, purpose, profile generation and destination',
      });
    }
    if (
      command.useKind !== 'MODEL_PROCESSING' &&
      (command.scope.modelRole.mode === 'EXACT' ||
        command.scope.modelPurpose.mode === 'EXACT' ||
        (command.useKind !== 'EXTERNAL_SEARCH_QUERY' && command.scope.destinationFingerprint.mode === 'EXACT'))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scope'],
        message: 'only model processing carries model role or purpose; external search alone may carry a non-model destination',
      });
    }
  });
export type GrantDataUseCommand = z.input<typeof GrantDataUseCommandSchema>;
export type ParsedGrantDataUseCommand = z.output<typeof GrantDataUseCommandSchema>;

/** One stable identity for one grant scope; generations remain separate facts. */
export function dataUseScopeTargetKey(input: { useKind: DataUseKind; userId: string; scope: DataUseScope }): string {
  return JSON.stringify([input.useKind, input.userId, canonicalDataUseScopeJson(input.scope)]);
}

/** A logical Source ID is also its permanent late-replay deletion barrier key. */
export function sourceDeletionBarrierKey(sourceId: string): string {
  if (sourceId.length === 0) throw new Error('source id must not be empty');
  return sourceId;
}

export interface DataEligibility {
  readonly eligible: boolean;
  readonly generation: number;
  readonly matchedGrants: readonly DataUseGrant[];
}

export interface DataEligibilityPort {
  checkEligibility(request: DataEligibilityRequest): DataEligibility;
}

/** Freezes one unambiguous exact grant. Security consumers must not choose
 * among overlapping grants or substitute the use-wide generation. */
export function exactEligibleDataUseGrant(eligibility: DataEligibility): DataUseGrant | null {
  return eligibility.eligible && eligibility.matchedGrants.length === 1 ? (eligibility.matchedGrants[0] ?? null) : null;
}
