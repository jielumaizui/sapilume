export class ControlCenterPortConflict extends Error {
  readonly code = 'CONTROL_CENTER_PORT_CONFLICT';
  constructor(readonly ports: number[]) {
    super(`Control Center port unavailable: ${ports.join(', ')}`);
    this.name = 'ControlCenterPortConflict';
  }
}

export class ControlCenterPortInvalid extends Error {
  readonly code = 'CONTROL_CENTER_PORT_INVALID';
  constructor(port: number) {
    super(`Control Center port must be an integer in 1-65535, got: ${port}`);
    this.name = 'ControlCenterPortInvalid';
  }
}

export function controlCenterCandidatePorts(input: {
  explicitPort: number | undefined;
  existingPort: number | undefined;
  defaultPort: number;
  probeLimit: number;
}): number[] {
  if (input.explicitPort !== undefined) {
    if (!Number.isInteger(input.explicitPort) || input.explicitPort < 1 || input.explicitPort > 65535) {
      throw new ControlCenterPortInvalid(input.explicitPort);
    }
    return [input.explicitPort];
  }
  if (input.existingPort !== undefined) return [input.existingPort];
  return Array.from({ length: input.probeLimit }, (_unused, index) => input.defaultPort + index);
}

/** Probes only a fresh-install candidate set; persisted lifecycle ports never move. */
export async function selectAvailableControlCenterPort(ports: readonly number[]): Promise<number> {
  for (const port of ports) {
    const available = await new Promise<boolean>((resolve, reject) => {
      const server = createServer();
      server.once('error', (error) => {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') resolve(false);
        else reject(error);
      });
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
        server.close((error) => (error === undefined ? resolve(true) : reject(error)));
      });
    });
    if (available) return port;
  }
  throw new ControlCenterPortConflict([...ports]);
}
import { createServer } from 'node:net';
