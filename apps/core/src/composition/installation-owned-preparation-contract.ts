import { z } from 'zod';
import { RootIdentityV1Schema } from './root-identity-v1-schema.js';
import { samePersistentRootIdentityV1, type RootIdentityV1 } from './root-identity-v1.js';

/** Only fixed INSTALL containers with actual materializer or service consumers. */
export const INSTALL_CONTAINER_KEYS = [
  'GENERATIONS',
  'EXECUTABLE_PARENT',
  'DATA_PARENT',
  'RUNTIME_PARENT',
  'LAUNCHER_PARENT',
  'OPERATIONS_PARENT',
  'LOGS_PARENT',
] as const;
export const INSTALL_LOG_STREAMS = ['STDOUT', 'STDERR'] as const;
export type InstallContainerKey = (typeof INSTALL_CONTAINER_KEYS)[number];
export type InstallLogStream = (typeof INSTALL_LOG_STREAMS)[number];

/** Transient capabilities for actual INSTALL materializers; these do not grant deletion rights. */
export interface InstallMaterializationParents {
  readonly control: RootIdentityV1;
  readonly executable: RootIdentityV1;
  readonly data: RootIdentityV1;
  readonly runtime: RootIdentityV1;
  readonly launcher: RootIdentityV1;
  readonly operations: RootIdentityV1;
}

const containerKey = z.enum(INSTALL_CONTAINER_KEYS);
const stream = z.enum(INSTALL_LOG_STREAMS);
const fileIdentity = z
  .object({
    platform: z.enum(['darwin', 'win32']),
    deviceIdDecimal: z.string().regex(/^[1-9][0-9]*$/u),
    inodeDecimal: z.string().regex(/^[1-9][0-9]*$/u),
  })
  .strict()
  .readonly();
const containerIntent = z
  .object({ key: containerKey, parentIdentity: RootIdentityV1Schema, createdIdentity: RootIdentityV1Schema.nullable() })
  .strict()
  .readonly();
const logIntent = z.object({ stream, logsRootIdentity: RootIdentityV1Schema, createdIdentity: fileIdentity.nullable() }).strict().readonly();

export const InstallOwnedPreparationSchema = z
  .object({
    schema: z.literal('INSTALL_OWNED_PREPARATION_V1'),
    containers: z.array(containerIntent).max(INSTALL_CONTAINER_KEYS.length).readonly(),
    initialLogs: z.array(logIntent).max(INSTALL_LOG_STREAMS.length).readonly(),
  })
  .strict()
  .superRefine((value, context) => {
    const issue = (message: string): void => context.addIssue({ code: 'custom', message });
    for (const [index, container] of value.containers.entries()) {
      const previous = value.containers[index - 1];
      if (
        previous !== undefined &&
        (INSTALL_CONTAINER_KEYS.indexOf(previous.key) >= INSTALL_CONTAINER_KEYS.indexOf(container.key) || previous.createdIdentity === null)
      ) {
        issue('install container intents must be unique, ordered and serial');
      }
      if (container.createdIdentity !== null && container.createdIdentity.platform !== container.parentIdentity.platform) {
        issue('install container identity platforms disagree');
      }
      if (container.key === 'EXECUTABLE_PARENT' || container.key === 'DATA_PARENT') {
        const parent = value.containers.find(({ key }) => key === 'GENERATIONS');
        if (parent !== undefined && (parent.createdIdentity === null || !samePersistentRootIdentityV1(parent.createdIdentity, container.parentIdentity))) {
          issue('install child intent precedes its exact parent identity');
        }
      }
    }
    if (value.initialLogs.length > 0 && value.containers.some(({ createdIdentity }) => createdIdentity === null)) {
      issue('initial log intents precede completed container identities');
    }
    for (const [index, log] of value.initialLogs.entries()) {
      const previous = value.initialLogs[index - 1];
      if (
        previous !== undefined &&
        (INSTALL_LOG_STREAMS.indexOf(previous.stream) >= INSTALL_LOG_STREAMS.indexOf(log.stream) || previous.createdIdentity === null)
      ) {
        issue('initial log intents must be unique, ordered and serial');
      }
      if (log.logsRootIdentity.platform !== 'darwin' || (log.createdIdentity !== null && log.createdIdentity.platform !== 'darwin')) {
        issue('only the macOS service has INSTALL log file consumers');
      }
      const parent = value.containers.find(({ key }) => key === 'LOGS_PARENT');
      if (parent !== undefined && (parent.createdIdentity === null || !samePersistentRootIdentityV1(parent.createdIdentity, log.logsRootIdentity))) {
        issue('initial log intent differs from its exact parent identity');
      }
    }
  })
  .readonly();

export const InstallContainerStateSchema = z
  .object({ schema: z.literal('INSTALL_CONTAINER_V1'), key: containerKey, parentIdentity: RootIdentityV1Schema, identity: RootIdentityV1Schema })
  .strict()
  .refine((value) => value.parentIdentity.platform === value.identity.platform, 'install container state platforms disagree')
  .readonly();
export const InstallInitialLogStateSchema = z
  .object({ schema: z.literal('INSTALL_INITIAL_LOG_V1'), stream, logsRootIdentity: RootIdentityV1Schema, fileIdentity })
  .strict()
  .refine((value) => value.logsRootIdentity.platform === 'darwin' && value.fileIdentity.platform === 'darwin', 'initial log state is not macOS')
  .readonly();

export type InstallOwnedPreparation = z.infer<typeof InstallOwnedPreparationSchema>;
export type InstallContainerState = z.infer<typeof InstallContainerStateSchema>;
export type InstallInitialLogState = z.infer<typeof InstallInitialLogStateSchema>;
