import { z } from 'zod';
import { AgentConnectionPreferenceSchema } from '../../modules/user-control/user-control-contract.js';
import { AgentAdapterIdentitySchema, SupportedAgentDescriptorSchema } from '../../modules/user-control/agent-catalog-contract.js';
export type {
  AgentEvidenceGrade,
  AgentEvidenceLimitation,
} from '../../modules/user-control/agent-catalog-contract.js';

export const AgentConnectionStateSchema = z.enum(['WAITING_FOR_AGENT', 'CONNECTING', 'CONNECTED', 'DETACHED', 'REBIND_REQUIRED', 'INCOMPATIBLE', 'ERROR']);
export type AgentConnectionState = z.infer<typeof AgentConnectionStateSchema>;

export const AgentConnectionReasonCodeSchema = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[A-Z0-9]+(?:_[A-Z0-9]+)*$/);
export type AgentConnectionReasonCode = z.infer<typeof AgentConnectionReasonCodeSchema>;

export const AgentConnectionReasonTextSchema = z
  .object({
    title: z.string().min(1),
    impact: z.string().min(1),
    action: z.string().min(1),
  })
  .strict();

export const AgentConnectionReasonSchema = z
  .object({
    code: AgentConnectionReasonCodeSchema,
    zh: AgentConnectionReasonTextSchema,
    en: AgentConnectionReasonTextSchema,
  })
  .strict();
export type AgentConnectionReason = z.infer<typeof AgentConnectionReasonSchema>;

export const AgentSurfaceObservationSchema = z
  .object({
    surfaceId: z.string().min(1),
    displayName: z.string().min(1),
    version: z.string().min(1).nullable(),
    detected: z.boolean(),
    error: z.string().min(1).nullable(),
  })
  .strict();

export const AgentIntegrationObservationSchema = z
  .object({
    kind: z.string().min(1),
    displayName: z.object({ zh: z.string().min(1), en: z.string().min(1) }).strict(),
    configurationName: z.object({ zh: z.string().min(1), en: z.string().min(1) }).strict(),
    installed: z.boolean(),
    version: z.string().min(1).nullable(),
    configured: z.boolean(),
  })
  .strict();

export const AgentObservedStateSchema = z
  .object({
    state: AgentConnectionStateSchema,
    reason: AgentConnectionReasonSchema.nullable(),
    surfaces: z.array(AgentSurfaceObservationSchema),
    integration: AgentIntegrationObservationSchema.nullable(),
  })
  .strict();
export type AgentObservedState = z.infer<typeof AgentObservedStateSchema>;

export const AgentListEntrySchema = SupportedAgentDescriptorSchema.unwrap()
  .extend({
    provider: z
      .object({
        adapter: AgentAdapterIdentitySchema,
        agentRegistrationId: z.string().min(1),
        preference: AgentConnectionPreferenceSchema,
        observed: AgentObservedStateSchema,
        openGapCount: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((entry, context) => {
    if (entry.provider === null) return;
    if (entry.provider.adapter.agentType !== entry.agentType) {
      context.addIssue({
        code: 'custom',
        path: ['provider', 'adapter', 'agentType'],
        message: 'provider adapter must belong to the catalog entry',
      });
    }
    if (!entry.surfaces.some(({ surfaceId }) => surfaceId === entry.provider?.adapter.surfaceId)) {
      context.addIssue({
        code: 'custom',
        path: ['provider', 'adapter', 'surfaceId'],
        message: 'provider adapter surface must belong to the catalog entry',
      });
    }
    const providerSurface = entry.surfaces.find(({ surfaceId }) => surfaceId === entry.provider?.adapter.surfaceId);
    if (!providerSurface?.evidence.some(({ contractVersion }) => contractVersion === entry.provider?.adapter.contractVersion)) {
      context.addIssue({
        code: 'custom',
        path: ['provider', 'adapter', 'contractVersion'],
        message: 'provider adapter contract must have catalog capability evidence',
      });
    }
  })
  .readonly();
export type AgentListEntry = z.infer<typeof AgentListEntrySchema>;
export type ProviderAgentListEntry = AgentListEntry & {
  readonly provider: NonNullable<AgentListEntry['provider']>;
};

export function hasAgentProvider(agent: AgentListEntry): agent is ProviderAgentListEntry {
  return agent.provider !== null;
}

export interface AgentConnectionStateText {
  readonly zh: string;
  readonly en: string;
}

export const AGENT_CONNECTION_STATE_TEXT: Record<AgentConnectionState, AgentConnectionStateText> = {
  WAITING_FOR_AGENT: { zh: '未检测到', en: 'Not detected' },
  CONNECTING: { zh: '连接中', en: 'Connecting' },
  CONNECTED: { zh: '已连接', en: 'Connected' },
  DETACHED: { zh: '已断开', en: 'Detached' },
  REBIND_REQUIRED: { zh: '需要重新绑定', en: 'Rebind required' },
  INCOMPATIBLE: { zh: '不兼容', en: 'Incompatible' },
  ERROR: { zh: '错误', en: 'Error' },
};
