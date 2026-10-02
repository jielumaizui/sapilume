import { AutonomySetupViewSchema, type AutonomySetupCommand } from '@sapilume/core/control-center/autonomy-contract';
import { browserSessionTransport } from './transport';

export const autonomyClient = {
  read(signal?: AbortSignal) {
    return browserSessionTransport.read(AutonomySetupViewSchema, '/api/v1/autonomy', undefined, signal);
  },
  configure(input: AutonomySetupCommand) {
    return browserSessionTransport.enqueueCommand('autonomy', async () =>
      AutonomySetupViewSchema.parse(await browserSessionTransport.command('/api/v1/autonomy', input)),
    );
  },
};
