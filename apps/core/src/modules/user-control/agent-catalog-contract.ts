import { z } from 'zod';
import { AgentTypeIdSchema, type AgentTypeId } from './user-control-contract.js';

export const AgentSurfaceIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
export type AgentSurfaceId = z.infer<typeof AgentSurfaceIdSchema>;

export const AgentNativeSurfaceSchema = z.enum(['TUI', 'IM_GATEWAY', 'IDE', 'DESKTOP']);
export type AgentNativeSurface = z.infer<typeof AgentNativeSurfaceSchema>;
export const AgentOperatingSystemSchema = z.enum(['MACOS', 'WINDOWS', 'LINUX']);
export const AgentArchitectureSchema = z.enum(['X64', 'ARM64']);
export const AgentRuntimeEnvironmentSchema = z.enum(['NATIVE', 'WSL']);

export const AgentEvidenceGradeSchema = z.enum([
  'NATIVE_FULL_VERIFIED',
  'MANAGED_SURFACE_FULL_VERIFIED',
  'IMPLEMENTED_VERIFICATION_PENDING',
  'UPSTREAM_SURFACE_BLOCKED',
  'UNSUPPORTED_PLATFORM_UPSTREAM',
  'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED',
  'INSTALLATION_REPAIR_REQUIRED',
  'NATIVE_TUI_CONTEXT_AND_HOST_NOTICE_VERIFIED',
  'NATIVE_TUI_CONTEXT_AND_BEHAVIOR_VERIFIED',
  'NATIVE_GATEWAY_CONTEXT_VERIFIED',
  'NATIVE_TUI_CONTEXT_VERIFIED',
]);
export type AgentEvidenceGrade = z.infer<typeof AgentEvidenceGradeSchema>;

export const AgentEvidenceLimitationSchema = z.enum([
  'FULL_ADAPTER_PENDING',
  'USER_NOTICE_MODEL_MEDIATED',
  'WINDOWS_REAL_VALIDATION_PENDING',
  'WINDOWS_EARLY_BETA',
  'WINDOWS_REQUIRES_GIT_BASH',
  'WINDOWS_CLI_UNSUPPORTED_UPSTREAM',
  'UPSTREAM_RUNTIME_BLOCKED',
  'NATIVE_RUNTIME_PACKAGE_UNAVAILABLE',
  'NATIVE_TURN_IDENTITY_UNAVAILABLE',
  'WSL_OPTION_AVAILABLE',
  'SESSION_LIFECYCLE_PARTIAL',
]);
export type AgentEvidenceLimitation = z.infer<typeof AgentEvidenceLimitationSchema>;

export const AgentProductVersionRangeSchema = z
  .object({
    minimumInclusive: z.string().min(1),
    maximumInclusive: z.string().min(1),
  })
  .strict()
  .readonly();

export const AgentPlatformSchema = z
  .object({
    os: AgentOperatingSystemSchema,
    arch: AgentArchitectureSchema,
    environment: AgentRuntimeEnvironmentSchema,
  })
  .strict()
  .readonly();
export type AgentPlatform = z.infer<typeof AgentPlatformSchema>;

/** Version- and platform-bound evidence for one native Agent surface. */
export const AgentCapabilityEvidenceSchema = z
  .object({
    productVersionRange: AgentProductVersionRangeSchema,
    platform: AgentPlatformSchema,
    contractVersion: z.string().min(1).nullable(),
    evidenceGrade: AgentEvidenceGradeSchema,
    limitations: z.array(AgentEvidenceLimitationSchema).readonly(),
  })
  .strict()
  .readonly();
export type AgentCapabilityEvidence = z.infer<typeof AgentCapabilityEvidenceSchema>;

export const AgentSurfaceDescriptorSchema = z
  .object({
    surfaceId: AgentSurfaceIdSchema,
    kind: AgentNativeSurfaceSchema,
    evidence: z.array(AgentCapabilityEvidenceSchema).min(1).readonly(),
  })
  .strict()
  .readonly();
export type AgentSurfaceDescriptor = z.infer<typeof AgentSurfaceDescriptorSchema>;

export const SupportedAgentDescriptorSchema = z
  .object({
    agentType: AgentTypeIdSchema,
    displayName: z.string().min(1),
    surfaces: z.array(AgentSurfaceDescriptorSchema).min(1).readonly(),
  })
  .strict()
  .readonly();
export type SupportedAgentDescriptor = z.infer<typeof SupportedAgentDescriptorSchema>;

const AGENT_ADAPTER_IDENTITY_SHAPE = {
  agentType: AgentTypeIdSchema,
  surfaceId: AgentSurfaceIdSchema,
  contractVersion: z.string().min(1),
  capabilityExecution: z.boolean(),
} as const;

export const AgentAdapterIdentitySchema = z.object(AGENT_ADAPTER_IDENTITY_SHAPE).strict().readonly();
export type AgentAdapterIdentity = z.infer<typeof AgentAdapterIdentitySchema>;

export const AgentAdapterDescriptorSchema = z
  .object({
    ...AGENT_ADAPTER_IDENTITY_SHAPE,
    contextRefreshSurface: z.enum(['NONE', 'EXPLICIT_MCP_TOOL']),
    /** Omission retains existing adapters' detected-installation policy. New admissions can require explicit opt-in. */
    autoEnableOnFirstDeployment: z.boolean().optional(),
    gapIssueObjectKeys: z.array(z.string().min(1)).readonly(),
  })
  .strict()
  .readonly();
export type AgentAdapterDescriptor = z.infer<typeof AgentAdapterDescriptorSchema>;

export function agentAdapterIdentity(descriptor: AgentAdapterDescriptor): AgentAdapterIdentity {
  const { agentType, surfaceId, contractVersion, capabilityExecution } = descriptor;
  return { agentType, surfaceId, contractVersion, capabilityExecution };
}

export interface SupportedAgentCatalog {
  list(): readonly SupportedAgentDescriptor[];
  descriptor(agentType: AgentTypeId): SupportedAgentDescriptor | null;
}
