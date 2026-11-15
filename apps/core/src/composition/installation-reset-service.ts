import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import type { InstallLayout } from './install-layout.js';
import { InstallationResetRefused } from './installation-reset-errors.js';

const invalid = (detail: string): InstallationResetRefused => new InstallationResetRefused('INSTALLATION_RESET_TARGET_REFUSED', detail);

export interface InstallationResetService {
  readonly kind: 'macos-launch-agent';
  readonly serviceId: string;
  readonly definitionPath: string;
  readonly definitionDigest: `sha256:${string}`;
  readonly programExecutable: string;
  readonly present: boolean;
  readonly wasLoaded: boolean;
}

export async function servicePlan(
  owners: { readonly layout: Pick<InstallLayout, 'coreServiceId' | 'coreServiceDefinitionPath'>; readonly launcher: CoreServiceController },
  descriptor: CoreServiceDescriptor,
  allowed: boolean,
): Promise<InstallationResetService> {
  if (owners.launcher.serviceId !== owners.layout.coreServiceId || owners.launcher.definitionPath !== owners.layout.coreServiceDefinitionPath) {
    throw invalid('native service owner differs from the resolved installation layout');
  }
  const expected = owners.launcher.renderDefinition(descriptor);
  const installed = owners.launcher.readInstalledDefinition();
  if (installed !== null && (!allowed || installed !== expected)) throw invalid('installed native service definition is foreign or changed');
  const programExecutable = descriptor.programArguments[0];
  if (programExecutable === undefined || !isAbsolute(programExecutable)) throw invalid('native service program executable is absent or relative');
  return Object.freeze({
    kind: 'macos-launch-agent',
    serviceId: owners.launcher.serviceId,
    definitionPath: owners.launcher.definitionPath,
    definitionDigest: `sha256:${createHash('sha256').update(expected).digest('hex')}`,
    programExecutable,
    present: installed !== null,
    wasLoaded: await owners.launcher.isLoaded(),
  });
}
