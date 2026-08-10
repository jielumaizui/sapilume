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
