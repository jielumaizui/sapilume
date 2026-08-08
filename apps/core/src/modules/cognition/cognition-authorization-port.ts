import type { CognitionChannel } from './cognition-contract.js';
import type { EffectiveCognitionScope } from './cognition-scope-contract.js';

/** UserControl owns the explicit authorization and shape of a scope change. */
export interface CognitionScopeAuthorizationPort {
  authorizeCognitionScopeChange(input: {
    readonly projectId: string;
    readonly requestedScope: EffectiveCognitionScope;
    readonly scopeAgentRegistrationId: string | null;
    readonly commandChannel: CognitionChannel;
    /** The original user command is the only textual authorization evidence. */
    readonly commandText: string;
    /** Opaque existing command identity; its text is not copied into a new owner. */
    readonly commandId: string;
    readonly authorizationBasis: 'COMMAND_TEXT' | 'BROWSER_SCOPE_DIALOG';
  }): {
    readonly effectiveScope: EffectiveCognitionScope;
    readonly scopeAgentRegistrationId: string | null;
    readonly authorizationBasis: 'COMMAND_TEXT' | 'BROWSER_SCOPE_DIALOG' | null;
    readonly authorizationCommandId: string | null;
  };
}
