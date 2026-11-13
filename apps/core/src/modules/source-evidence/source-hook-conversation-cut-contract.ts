import { z } from 'zod';
import { AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH } from '@sapilume/contracts/agent-connector-limits';
import type { EvidenceSpanView } from './source-evidence-contract.js';

/** Immutable accepted Hook target; it carries identities and order, never conversation content. */
export const SourceHookConversationCutSchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1).max(AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH),
    nativeSessionId: z.string().min(1).max(AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH),
    captureSourceId: z.string().min(1),
    commandTurnId: z.string().min(1),
    commandNativeTurnId: z.string().min(1).max(AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH),
    commandAcceptanceSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    target: z
      .object({
        connectorTurnId: z.string().min(1),
        nativeTurnId: z.string().min(1).max(AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH),
        liveObservationSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine((cut) => cut.target === null || (cut.target.liveObservationSeq < cut.commandAcceptanceSeq && cut.target.nativeTurnId !== cut.commandNativeTurnId));
export type SourceHookConversationCut = z.infer<typeof SourceHookConversationCutSchema>;

export type HookConversationTargetResolution =
  | { readonly state: 'READY'; readonly spans: readonly EvidenceSpanView[] }
  | { readonly state: 'PENDING' }
  | { readonly state: 'UNAVAILABLE' };
