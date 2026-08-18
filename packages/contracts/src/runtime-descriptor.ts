import { z } from 'zod';

export const RUNTIME_DESCRIPTOR_SCHEMA_VERSION = 2;
export const RUNTIME_DESCRIPTOR_FILENAME = 'control-center.runtime.json';

/**
 * On-disk contract between core and its launchers/bridges: where the running
 * core listens and which installation it serves. Contains no secrets and no
 * user content.
 */
export const RuntimeDescriptorSchema = z
  .object({
    schemaVersion: z.literal(RUNTIME_DESCRIPTOR_SCHEMA_VERSION),
    runtimeId: z.string().min(1),
    installationId: z.string().min(1),
    /** Non-secret Keychain account name for both bootstrap services. */
    bootstrapCredentialAccount: z.string().min(1),
    pid: z.number().int().positive(),
    /** Parent process captured at Core start; used only for native service attribution. */
    parentPid: z.number().int().positive().optional(),
    port: z.number().int().min(1).max(65535),
    canonicalUrl: z.url(),
    startedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine(
    (descriptor) => {
      const url = new URL(descriptor.canonicalUrl);
      return url.protocol === 'http:' && Number(url.port) === descriptor.port;
    },
    { message: 'runtime URL and port must agree' },
  );
export type RuntimeDescriptor = z.infer<typeof RuntimeDescriptorSchema>;

/** Content-free proof that a listener is the exact runtime named by the descriptor. */
export const CoreLivenessPayloadSchema = z
  .object({
    status: z.literal('ok'),
    runtimeId: z.string().min(1),
  })
  .strict();
export type CoreLivenessPayload = z.infer<typeof CoreLivenessPayloadSchema>;

/** Bounded, content-free bridge diagnostics file inside the Sapilume data dir. */
export const PLATFORM_DIAGNOSTICS_FILENAME = 'platform-diagnostics.jsonl';

/** launchd label of the current-user core LaunchAgent (shared by installer + bridge). */
export const CORE_LAUNCH_AGENT_LABEL = 'com.sapilume.core';

/** Prevents an in-flight bridge from restarting core while uninstall owns shutdown. */
export const CORE_UNINSTALL_MARKER_FILENAME = 'uninstall.in-progress';
