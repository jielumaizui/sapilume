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

export const AgentConnectionPreferenceSchema = z.enum(['enabled', 'disabled']);
export type AgentConnectionPreference = z.infer<typeof AgentConnectionPreferenceSchema>;

export const AgentConnectionSchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    agentType: SupportedAgentTypeSchema,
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
