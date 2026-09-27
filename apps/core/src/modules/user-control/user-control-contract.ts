import { z } from 'zod';

export const LocaleSchema = z.enum(['zh', 'en']);
export type Locale = z.infer<typeof LocaleSchema>;

export const OnboardingStepSchema = z.enum(['bookmark', 'language', 'done']);
export type OnboardingStep = z.infer<typeof OnboardingStepSchema>;

const incompleteUserControlStateSchema = z
  .object({
    userId: z.string().min(1),
    locale: LocaleSchema.nullable(),
    onboardingStep: z.enum(['bookmark', 'language']),
  })
  .strict();

const completedUserControlStateSchema = z
  .object({
    userId: z.string().min(1),
    locale: LocaleSchema,
    onboardingStep: z.literal('done'),
  })
  .strict();

export const UserControlStateSchema = z.discriminatedUnion('onboardingStep', [incompleteUserControlStateSchema, completedUserControlStateSchema]);
export type UserControlState = z.infer<typeof UserControlStateSchema>;

export const UserControlLocaleCommandSchema = z.object({ locale: LocaleSchema }).strict();

export const UserControlEmptyCommandSchema = z.object({}).strict();

export const UserControlCommandResponseSchema = z.object({ userControl: UserControlStateSchema }).strict();
export type UserControlCommandResponse = z.infer<typeof UserControlCommandResponseSchema>;

/**
 * Open, stable identifier for an external Agent product. Release support is
 * owned by the build-time catalog, never by this vocabulary schema.
 */
export const AgentTypeIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .brand<'AgentTypeId'>();
export type AgentTypeId = z.infer<typeof AgentTypeIdSchema>;

export function agentTypeId(value: string): AgentTypeId {
  return AgentTypeIdSchema.parse(value);
}

/** Stable local-instance identity for one registration of an Agent type. */
export const AgentInstanceKeySchema = z.string().min(1).max(128);
export type AgentInstanceKey = z.infer<typeof AgentInstanceKeySchema>;

/** The only instance that P1 production Connector paths may address. */
export const PRIMARY_AGENT_INSTANCE_KEY = 'primary' as const;

export const AgentConnectionPreferenceSchema = z.enum(['enabled', 'disabled']);
export type AgentConnectionPreference = z.infer<typeof AgentConnectionPreferenceSchema>;

export const AgentConnectionSchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    agentType: AgentTypeIdSchema,
    agentInstanceKey: AgentInstanceKeySchema,
    preference: AgentConnectionPreferenceSchema,
  })
  .strict();
export type AgentConnection = z.infer<typeof AgentConnectionSchema>;

export const AgentPreferenceCommandSchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    preference: AgentConnectionPreferenceSchema,
  })
  .strict();

export const LocalAgentBindingSchema = z
  .object({
    bindingId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    agentInstallationId: z.string().min(1),
    keychainAccount: z.string().min(1),
    secretHash: z.string().min(1),
    observedPluginDefinitionDigest: z.string().min(1).nullable(),
    status: z.enum(['active', 'revoked']),
  })
  .strict();
export type LocalAgentBinding = z.infer<typeof LocalAgentBindingSchema>;

export const AgentRebindCommandSchema = z.object({ agentRegistrationId: z.string().min(1) }).strict();

/** Wire protocol of the configured endpoint; never inferred from its host or model name. */
export const ModelAdapterKindSchema = z.enum(['OPENAI_COMPATIBLE', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES']);
export type ModelAdapterKind = z.infer<typeof ModelAdapterKindSchema>;

/** Sapilume's internal model roles (design §7.1) — never an external Agent's model. */
export const ModelRoleSchema = z.enum(['LLM', 'EMBEDDING', 'RERANKER']);
export type ModelRole = z.infer<typeof ModelRoleSchema>;
export const MODEL_ROLES = ModelRoleSchema.options;

/**
 * The frozen remote destination policy of one model profile (design §7.1):
 * scheme/host/port/base path/TLS/proxy/redirect/transport are pinned at save
 * time; redirects are denied by default and any cross-origin, HTTPS→HTTP or
 * route drift is refused before a request body is ever sent. Receipts never
 * carry request bodies or API keys.
 */
export const ModelDestinationPolicySchema = z
  .object({
    scheme: z.literal('https'),
    host: z.string().min(1).max(512),
    port: z.number().int().min(1).max(65_535),
    basePath: z.string().min(1).max(2_048),
    tls: z.literal('required'),
    proxy: z.literal('none'),
    redirect: z.literal('deny'),
    transport: z.literal('https-fetch/1'),
  })
  .strict();
export type ModelDestinationPolicy = z.infer<typeof ModelDestinationPolicySchema>;

/**
 * Parses and freezes the destination of a remote model endpoint. The
 * contract is HTTPS-only: no query, fragment or userinfo, a non-empty host
 * and a path (defaulting to '/'). Anything else — every http URL, loopback
 * http included — returns null. There is no LOCAL classification.
 */
export function freezeModelDestination(endpointUrl: string): ModelDestinationPolicy | null {
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (host.length === 0) return null;
  const parsed = ModelDestinationPolicySchema.safeParse({
    scheme: 'https',
    host,
    port: url.port === '' ? 443 : Number(url.port),
    basePath: url.pathname,
    tls: 'required',
    proxy: 'none',
    redirect: 'deny',
    transport: 'https-fetch/1',
  });
  return parsed.success ? parsed.data : null;
}

/** The send-time drift check: the request URL must still equal the frozen destination. */
export function modelDestinationMatches(endpointUrl: string, destination: ModelDestinationPolicy): boolean {
  const frozen = freezeModelDestination(endpointUrl);
  return frozen !== null && canonicalModelDestinationJson(frozen) === canonicalModelDestinationJson(destination);
}

/** Fixed-key-order persisted form of one destination policy. */
export function canonicalModelDestinationJson(destination: ModelDestinationPolicy): string {
  return JSON.stringify({
    scheme: destination.scheme,
    host: destination.host,
    port: destination.port,
    basePath: destination.basePath,
    tls: destination.tls,
    proxy: destination.proxy,
    redirect: destination.redirect,
    transport: destination.transport,
  });
}

export function parseModelDestinationJson(destinationJson: string): ModelDestinationPolicy {
  return ModelDestinationPolicySchema.parse(JSON.parse(destinationJson));
}

export const CognitionModelProfileStateSchema = z.enum(['candidate', 'verified', 'active', 'retired']);
export type CognitionModelProfileState = z.infer<typeof CognitionModelProfileStateSchema>;

export const MODEL_PROFILE_TIMEOUT_MS_DEFAULT = 30_000;
export const MODEL_PROFILE_TIMEOUT_MS_MIN = 1_000;
export const MODEL_PROFILE_TIMEOUT_MS_MAX = 120_000;
export const EMBEDDING_DIMENSION_MIN = 1;
export const EMBEDDING_DIMENSION_MAX = 16_384;
export const RERANKER_CANDIDATE_LIMIT_MAX = 100;

export const LlmStructuredOutputModeSchema = z.enum(['json_schema', 'json_object']);
export type LlmStructuredOutputMode = z.infer<typeof LlmStructuredOutputModeSchema>;

export const LlmModelProfileLimitsSchema = z
  .object({
    kind: z.literal('LLM'),
    inputBudgetTokens: z.number().int().min(1),
    outputBudgetTokens: z.number().int().min(1),
    structuredOutput: LlmStructuredOutputModeSchema.optional(),
    timeoutMs: z.number().int().min(MODEL_PROFILE_TIMEOUT_MS_MIN).max(MODEL_PROFILE_TIMEOUT_MS_MAX),
  })
  .strict();

export const EmbeddingModelProfileLimitsSchema = z
  .object({
    kind: z.literal('EMBEDDING'),
    dimension: z.number().int().min(EMBEDDING_DIMENSION_MIN).max(EMBEDDING_DIMENSION_MAX),
    timeoutMs: z.number().int().min(MODEL_PROFILE_TIMEOUT_MS_MIN).max(MODEL_PROFILE_TIMEOUT_MS_MAX),
  })
  .strict();

export const RerankerModelProfileLimitsSchema = z
  .object({
    kind: z.literal('RERANKER'),
    candidateLimit: z.number().int().min(1).max(RERANKER_CANDIDATE_LIMIT_MAX),
    timeoutMs: z.number().int().min(MODEL_PROFILE_TIMEOUT_MS_MIN).max(MODEL_PROFILE_TIMEOUT_MS_MAX),
  })
  .strict();

export const ModelProfileLimitsSchema = z.discriminatedUnion('kind', [
  LlmModelProfileLimitsSchema,
  EmbeddingModelProfileLimitsSchema,
  RerankerModelProfileLimitsSchema,
]);
export type ModelProfileLimits = z.infer<typeof ModelProfileLimitsSchema>;

/**
 * Non-secret CognitionModelProfile state (design §7.1). One profile belongs
 * to exactly one SapilumeModelRole; the secret lives only in the
 * SecureCredentialStore. Editing provider/model/endpoint bumps the
 * generation so older scoped grants stop matching. Limits are discriminated
 * by the real role consumer: LLM owns token budgets, while Embedding owns its
 * response dimension, while Reranker bounds the eligible candidate cut.
 * Timeout is enforced by every role. Batch and billing limits do not exist
 * until a consumer can define and enforce them.
 */
export const CognitionModelProfileSchema = z
  .object({
    profileId: z.string().min(1),
    role: ModelRoleSchema,
    adapterKind: ModelAdapterKindSchema,
    endpointUrl: z.string().min(1),
    modelId: z.string().min(1),
    destination: ModelDestinationPolicySchema,
    credentialRef: z.string().min(1).nullable(),
    credentialFingerprint: z.string().min(1).nullable(),
    limits: ModelProfileLimitsSchema,
    capabilityFingerprint: z.string().min(1).nullable(),
    state: CognitionModelProfileStateSchema,
    generation: z.number().int().min(1),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((profile, context) => {
    if (profile.role !== 'LLM' && profile.adapterKind !== 'OPENAI_COMPATIBLE') {
      context.addIssue({ code: 'custom', path: ['adapterKind'], message: 'this protocol requires the LLM role' });
    }
    if (profile.role !== profile.limits.kind) {
      context.addIssue({
        code: 'custom',
        path: ['limits', 'kind'],
        message: 'model role and limits kind disagree',
      });
    }
    if ((profile.credentialRef === null) !== (profile.credentialFingerprint === null)) {
      context.addIssue({
        code: 'custom',
        path: ['credentialRef'],
        message: 'credential reference and fingerprint disagree',
      });
    }
  });
export type CognitionModelProfile = z.infer<typeof CognitionModelProfileSchema>;
