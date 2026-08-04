import { z } from 'zod';

/**
 * Cross-process wire contracts between the stateless Codex bridges and the
 * Sapilume core. This package owns wire vocabulary only; domain objects stay
 * with their owning modules, and browser-facing UI contracts stay in core's
 * browser-safe subpath exports.
 */

export const CONNECTOR_CONTRACT_VERSION = 1;

/**
 * Keychain service name of the InstallationBootstrapCredential, shared by the
 * core (writer) and the Codex bridges (reader). It gates only the
 * content-free bootstrap/status routes.
 */
export const CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE = 'com.sapilume.connector.bootstrap';

/**
 * AgentConnectionState vocabulary (v2.2), shared by the browser read model
 * and the connector status wire. Core's agent-connection-contract re-exports
 * these schemas so every consumer parses against one definition.
 */
export const AgentConnectionStateSchema = z.enum([
  'WAITING_FOR_AGENT',
  'CONNECTING',
  'CONNECTED',
  'DETACHED',
  'REBIND_REQUIRED',
  'INCOMPATIBLE',
  'ERROR',
]);
export type AgentConnectionState = z.infer<typeof AgentConnectionStateSchema>;

export const AgentConnectionReasonCodeSchema = z.enum([
  'CODEX_NOT_FOUND',
  'CODEX_PROBE_FAILED',
  'CODEX_VERSION_UNSUPPORTED',
  'CODEX_SURFACE_UNSUPPORTED',
  'CODEX_PLUGIN_NOT_INSTALLED',
  'CODEX_PLUGIN_DISABLED',
  'CODEX_PLUGIN_VERSION_MISMATCH',
  'CODEX_HOOK_TRUST_REQUIRED',
]);
export type AgentConnectionReasonCode = z.infer<typeof AgentConnectionReasonCodeSchema>;

export const AgentObservedStateSchema = z
  .object({
    state: AgentConnectionStateSchema,
    reasonCode: AgentConnectionReasonCodeSchema,
    cliVersion: z.string().min(1).nullable(),
    desktopVersion: z.string().min(1).nullable(),
    ideExtensionDetected: z.boolean(),
    pluginInstalled: z.boolean(),
    pluginVersion: z.string().min(1).nullable(),
    mcpServerConfigured: z.boolean(),
  })
  .strict();
export type AgentObservedState = z.infer<typeof AgentObservedStateSchema>;

/**
 * The `/internal/v1/bootstrap/status` payload and the `connector_status` MCP
 * tool result. Non-sensitive by contract: no secrets, paths, prompts, content
 * hashes or diagnostic payloads.
 */
export const ConnectorStatusResponseSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    agentType: z.literal('codex'),
    registration: z
      .object({
        agentRegistrationId: z.string().min(1),
        preference: z.enum(['enabled', 'disabled']),
      })
      .strict()
      .nullable(),
    observed: AgentObservedStateSchema.nullable(),
    plugin: z
      .object({
        marketplaceRegistered: z.boolean(),
        installed: z.boolean(),
        enabled: z.boolean(),
        installedVersion: z.string().min(1).nullable(),
        mcpServerConfigured: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type ConnectorStatusResponse = z.infer<typeof ConnectorStatusResponseSchema>;

/** Error envelope shared by internal connector routes. */
export const ConnectorInternalErrorSchema = z
  .object({ error: z.object({ code: z.string().min(1) }).strict() })
  .strict();
