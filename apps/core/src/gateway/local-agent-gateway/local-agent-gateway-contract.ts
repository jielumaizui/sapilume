export class LocalAgentGatewayNotSynced extends Error {
  readonly code = 'LOCAL_AGENT_GATEWAY_NOT_SYNCED';

  constructor() {
    super('LocalAgentGateway has not completed a provider sync yet');
    this.name = 'LocalAgentGatewayNotSynced';
  }
}

export class AgentBindingInvalid extends Error {
  readonly code = 'AGENT_BINDING_INVALID';

  constructor() {
    super('The presented LocalAgentBinding credential is missing or invalid');
    this.name = 'AgentBindingInvalid';
  }
}
