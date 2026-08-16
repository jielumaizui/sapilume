import { CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';

export const CONTROL_CENTER_BOOTSTRAP_SERVICE = 'com.sapilume.control-center.bootstrap';

/**
 * InstallationBootstrapCredential (detailed design §9.2): proves only the
 * same-OS-user installation scope for probe/bootstrap/status/rebind calls. It
 * carries no user content and is neither an agent identity nor a data
 * permission; Binding secrets arrive with F0-05. The service name is a
 * cross-process naming contract owned by @sapilume/contracts.
 */
export const CONNECTOR_BOOTSTRAP_SERVICE = CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE;
