import { createHash } from 'node:crypto';
import { basename, isAbsolute, resolve } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import type { InstallLayout } from './install-layout.js';
import { legacyServiceDescriptor } from './installation-lifecycle-baseline-support.js';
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

export function retiredServiceDescriptor(owners: { readonly layout: InstallLayout; readonly launcher: CoreServiceController }): CoreServiceDescriptor {
  const descriptor = legacyServiceDescriptor(owners.layout);
  const installed = owners.launcher.readInstalledDefinition();
  if (installed === null || installed === owners.launcher.renderDefinition(descriptor)) return descriptor;

  const marker = '/__sapilume_installation_reset_node__';
  const renderedMarker = owners.launcher.renderDefinition({
    ...descriptor,
    programArguments: [marker, ...descriptor.programArguments.slice(1)],
  });
  const markerOffset = renderedMarker.indexOf(marker);
  if (markerOffset < 0 || markerOffset !== renderedMarker.lastIndexOf(marker)) {
    throw invalid('native service renderer cannot isolate the historical program executable');
  }
  const prefix = renderedMarker.slice(0, markerOffset);
  const suffix = renderedMarker.slice(markerOffset + marker.length);
  if (!installed.startsWith(prefix) || !installed.endsWith(suffix) || installed.length <= prefix.length + suffix.length) {
    throw invalid('installed native service definition is foreign or changed');
  }
  const programExecutable = installed.slice(prefix.length, installed.length - suffix.length);
  if (
    Buffer.byteLength(programExecutable) > 4096 ||
    !isAbsolute(programExecutable) ||
    resolve(programExecutable) !== programExecutable ||
    basename(programExecutable) !== 'node' ||
    /[\0\r\n]/u.test(programExecutable)
  ) {
    throw invalid('installed native service program executable is invalid');
  }
  const historical = { ...descriptor, programArguments: [programExecutable, ...descriptor.programArguments.slice(1)] };
  if (owners.launcher.renderDefinition(historical) !== installed) {
    throw invalid('installed native service definition is foreign or changed');
  }
  return historical;
}
