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
    defaultProjectId: z.string().min(1).nullable(),
  })
  .strict();

const completedUserControlStateSchema = z
  .object({
    userId: z.string().min(1),
    locale: LocaleSchema,
    onboardingStep: z.literal('done'),
    defaultProjectId: z.string().min(1).nullable(),
  })
  .strict();

export const UserControlStateSchema = z.discriminatedUnion('onboardingStep', [
  incompleteUserControlStateSchema,
  completedUserControlStateSchema,
]);
export type UserControlState = z.infer<typeof UserControlStateSchema>;

export const UserControlLocaleCommandSchema = z.object({ locale: LocaleSchema }).strict();

export const UserControlEmptyCommandSchema = z.object({}).strict();

export const UserControlCommandResponseSchema = z
  .object({ userControl: UserControlStateSchema })
  .strict();
export type UserControlCommandResponse = z.infer<
  typeof UserControlCommandResponseSchema
>;

export const ProjectStateSchema = z
  .object({
    projectId: z.string().min(1),
    name: z.string().min(1),
  })
  .strict();
export type ProjectState = z.infer<typeof ProjectStateSchema>;

export const ProjectCreateCommandSchema = z.object({ name: z.string().min(1) }).strict();

export const ProjectRenameCommandSchema = z
  .object({ projectId: z.string().min(1), name: z.string().min(1) })
  .strict();

export const ProjectSelectCommandSchema = z
  .object({ projectId: z.string().min(1) })
  .strict();

export const ProjectCommandResponseSchema = z
  .object({
    userControl: UserControlStateSchema,
    projects: z.array(ProjectStateSchema),
  })
  .strict();
export type ProjectCommandResponse = z.infer<typeof ProjectCommandResponseSchema>;

/** Supported agent types with a production Connector (catalog grows per release). */
export const SupportedAgentTypeSchema = z.enum(['codex']);
export type SupportedAgentType = z.infer<typeof SupportedAgentTypeSchema>;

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
    agentType: SupportedAgentTypeSchema,
    agentInstanceKey: AgentInstanceKeySchema,
    preference: AgentConnectionPreferenceSchema,
    /** Registration-level authorized default Project for ProjectResolution. */
    defaultProjectId: z.string().min(1).nullable(),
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

export const AgentRebindCommandSchema = z
  .object({ agentRegistrationId: z.string().min(1) })
  .strict();

export const ProjectMappingKindSchema = z.enum(['cwd', 'native_session']);
export type ProjectMappingKind = z.infer<typeof ProjectMappingKindSchema>;

export const AgentProjectMappingSchema = z
  .object({
    mappingId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1).nullable(),
    kind: ProjectMappingKindSchema,
    key: z.string().min(1),
    projectId: z.string().min(1),
  })
  .strict();
export type AgentProjectMapping = z.infer<typeof AgentProjectMappingSchema>;

/** ProjectResolution (detailed design §6.5): never guess. */
export const ProjectResolutionSchema = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.literal('EXACT'),
      projectId: z.string().min(1),
      source: ProjectMappingKindSchema,
    })
    .strict(),
  z
    .object({ outcome: z.literal('AUTHORIZED_DEFAULT'), projectId: z.string().min(1) })
    .strict(),
  z
    .object({
      outcome: z.literal('AMBIGUOUS'),
      candidateProjectIds: z.array(z.string().min(1)).min(2),
    })
    .strict(),
  z.object({ outcome: z.literal('UNBOUND') }).strict(),
]);
export type ProjectResolution = z.infer<typeof ProjectResolutionSchema>;

export const AgentDefaultProjectCommandSchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    projectId: z.string().min(1).nullable(),
  })
  .strict();

export const AgentProjectMappingCommandSchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1).nullable(),
    kind: ProjectMappingKindSchema,
    key: z.string().min(1),
    projectId: z.string().min(1),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.kind === 'cwd' && value.connectorInstallationId !== null) {
      context.addIssue({
        code: 'custom',
        path: ['connectorInstallationId'],
        message: 'cwd mappings are installation-independent',
      });
    }
    if (value.kind === 'native_session' && value.connectorInstallationId === null) {
      context.addIssue({
        code: 'custom',
        path: ['connectorInstallationId'],
        message: 'native-session mappings require a connector installation identity',
      });
    }
  });

export const AgentProjectMappingRemoveCommandSchema = z
  .object({ mappingId: z.string().min(1) })
  .strict();

/** The first Sapilume ModelRole specialization: the OpenAI-compatible LLM. */
export const ModelAdapterKindSchema = z.enum(['OPENAI_COMPATIBLE']);
export type ModelAdapterKind = z.infer<typeof ModelAdapterKindSchema>;

export const ModelProcessingLocationSchema = z.enum(['LOCAL', 'REMOTE']);
export type ModelProcessingLocation = z.infer<typeof ModelProcessingLocationSchema>;

export const CognitionModelProfileStateSchema = z.enum([
  'candidate',
  'verified',
  'active',
  'retired',
]);
export type CognitionModelProfileState = z.infer<typeof CognitionModelProfileStateSchema>;

/**
 * Non-secret CognitionModelProfile state (design §8.3). The secret lives only
 * in the SecureCredentialStore; the database carries its account reference
 * and irreversible fingerprint. Editing provider/model/location bumps the
 * generation so older scoped grants stop matching.
 */
export const CognitionModelProfileSchema = z
  .object({
    profileId: z.string().min(1),
    adapterKind: ModelAdapterKindSchema,
    endpointUrl: z.string().min(1),
    modelId: z.string().min(1),
    processingLocation: ModelProcessingLocationSchema,
    credentialRef: z.string().min(1).nullable(),
    credentialFingerprint: z.string().min(1).nullable(),
    inputBudgetTokens: z.number().int().min(1),
    outputBudgetTokens: z.number().int().min(1),
    timeoutMs: z.number().int().min(1000).max(120000),
    state: CognitionModelProfileStateSchema,
    generation: z.number().int().min(1),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((profile, context) => {
    if ((profile.credentialRef === null) !== (profile.credentialFingerprint === null)) {
      context.addIssue({
        code: 'custom',
        path: ['credentialRef'],
        message: 'credential reference and fingerprint disagree',
      });
    }
  });
export type CognitionModelProfile = z.infer<typeof CognitionModelProfileSchema>;

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Endpoint classification (implementation plan §9.3): no query, fragment or
 * userinfo; loopback literals are LOCAL; every other host is REMOTE and must
 * use HTTPS. Returns null for anything outside that contract.
 */
export function classifyModelEndpoint(endpointUrl: string): {
  processingLocation: ModelProcessingLocation;
} | null {
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  if (LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())) {
    return { processingLocation: 'LOCAL' };
  }
  if (url.protocol !== 'https:') {
    return null;
  }
  return { processingLocation: 'REMOTE' };
}
