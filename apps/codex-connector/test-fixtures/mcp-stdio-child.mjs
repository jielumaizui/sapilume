import { AGENT_BINDING_CREDENTIAL_SERVICE, CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { runMcpMain } from '../dist/mcp-main.js';

const bindingSecret = process.env.SAPILUME_TEST_BINDING_SECRET;
const bootstrapSecret = process.env.SAPILUME_TEST_BOOTSTRAP_SECRET;
if (bindingSecret === undefined) throw new Error('SAPILUME_TEST_BINDING_SECRET is required');
if (bootstrapSecret === undefined) throw new Error('SAPILUME_TEST_BOOTSTRAP_SECRET is required');

await runMcpMain({
  credentialReader: (service) =>
    Promise.resolve(service === AGENT_BINDING_CREDENTIAL_SERVICE ? bindingSecret : service === CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE ? bootstrapSecret : null),
});
