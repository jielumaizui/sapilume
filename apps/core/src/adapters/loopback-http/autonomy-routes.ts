import { AutonomyScopeUnavailable } from '../../application/autonomy-setup.js';
import { ConfigurationRevisionConflict } from '../../application/configuration-store.js';
import { ModelProfileGenerationConflict, ModelProfileStateInvalid } from '../../application/model-profiles.js';
import { EvolutionCommandConflict } from '../../modules/evolution/evolution-comparison.js';
import { AgentRegistrationUnknown, ModelProfileUnknown } from '../../modules/user-control/user-control.js';
import { AutonomySetupCommandSchema, AutonomySetupViewSchema } from './contracts/autonomy.js';
import type { VerticalRouteContext } from './route-context.js';

export function registerAutonomyRoutes(
  context: VerticalRouteContext<'autonomySetup' | 'userControl' | 'agentGateway' | 'transaction', 'requireWebSession'>,
): void {
  const { app, options, requireWebSession, sendError } = context;
  app.get('/api/v1/autonomy', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return AutonomySetupViewSchema.parse(options.autonomySetup.read());
  });
  app.post('/api/v1/autonomy', async (request, reply) => {
    const parsed = AutonomySetupCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'AUTONOMY_COMMAND_INVALID');
    try {
      return options.transaction(() => {
        const before = options.userControl.listAgentConnections();
        const result = options.autonomySetup.configure(parsed.data);
        for (const connection of before) {
          if (connection.preference === 'enabled' && !parsed.data.envelope.agentRegistrationIds.includes(connection.agentRegistrationId))
            options.agentGateway.handlePreferenceDisabled(connection.agentRegistrationId);
        }
        return AutonomySetupViewSchema.parse(result);
      });
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown || error instanceof ModelProfileUnknown) return sendError(reply, 404, error.code);
      if (
        error instanceof ConfigurationRevisionConflict ||
        error instanceof EvolutionCommandConflict ||
        error instanceof ModelProfileGenerationConflict ||
        error instanceof ModelProfileStateInvalid ||
        error instanceof AutonomyScopeUnavailable
      )
        return sendError(reply, 409, error.code);
      throw error;
    }
  });
}
