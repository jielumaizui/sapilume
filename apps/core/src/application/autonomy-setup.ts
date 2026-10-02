import { ConfigurationRevisionConflict } from './configuration-store.js';
import { assertModelProcessingProfile } from './model-processing-authorization.js';
import type { ExternalSearchAuthorizationCommand } from './external-search-authorization-command.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope, type DataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { Evolution } from '../modules/evolution/evolution.js';
import type { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { AutonomyEnvelopeSchema, type AutonomyEnvelope } from '../modules/user-control/autonomy-envelope.js';
import { AUTONOMY_POLICY_KEY, type AutonomyMode } from '../modules/user-control/autonomy-policy.js';
import { AgentRegistrationUnknown, ModelProfileUnknown, type UserControl } from '../modules/user-control/user-control.js';
import { ModelProfileStateInvalid } from './model-profiles.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';

export class AutonomyScopeUnavailable extends Error {
  readonly code = 'AUTONOMY_SCOPE_UNAVAILABLE';
}

/** Coordinates existing UC, DL and EV writes in their shared transaction. */
export class AutonomySetup {
  constructor(
    private readonly dependencies: {
      readonly userControl: UserControl;
      readonly dataLifecycle: DataLifecycle;
      readonly sourceEvidence: SourceEvidence;
      readonly settings: EvolutionConfiguration;
      readonly evolution: Evolution;
      readonly externalSearch: ExternalSearchAuthorizationCommand;
      readonly transaction: <T>(operation: () => T) => T;
      readonly onConfigured?: () => void;
      readonly usage: () => {
        readonly day: string;
        readonly learning: { readonly calls: number; readonly reservedTokens: number | null; readonly actualTokens: number | null; readonly computeMs: number };
        readonly tasks: { readonly calls: number; readonly actualTokens: number | null; readonly computeMs: number | null };
      };
    },
  ) {}

  read() {
    const policy = this.dependencies.settings.autonomy.readEffective();
    const publicSearch = this.dependencies.externalSearch.read();
    return {
      mode: policy.mode,
      revision: policy.revision,
      envelope: policy.envelope,
      programmeRevision: this.dependencies.evolution.summary().revision,
      effectiveDailyCalls: this.dependencies.settings.read().remoteAttemptBudget,
      availablePublicSearchAuthorization:
        publicSearch?.state === 'ACTIVE' && publicSearch.scope.publicInputPolicy !== undefined
          ? {
              authorizationId: publicSearch.authorizationId,
              generation: publicSearch.generation,
              allowAdmittedWeb: publicSearch.scope.publicInputPolicy.allowAdmittedWeb,
              declaredPublicSpanCount: publicSearch.scope.publicInputPolicy.declaredPublicSpans.length,
            }
          : null,
      usage: this.dependencies.usage(),
    };
  }

  configure(input: {
    readonly commandId: string;
    readonly expectedRevision: number;
    readonly expectedProgrammeRevision: number;
    readonly mode: AutonomyMode;
    readonly envelope: AutonomyEnvelope;
  }) {
    const envelope = AutonomyEnvelopeSchema.parse(input.envelope);
    const d = this.dependencies;
    return d.transaction(() => {
      if (d.settings.autonomy.readEffective().revision !== input.expectedRevision) throw new ConfigurationRevisionConflict(AUTONOMY_POLICY_KEY);
      const profiles = d.userControl.listCognitionModelProfiles();
      const userId = d.userControl.getState().userId;
      for (const id of envelope.agentRegistrationIds) {
        if (d.userControl.getAgentConnection(id) === null) throw new AgentRegistrationUnknown(id);
      }
      const sources = envelope.sourceScope.kind === 'SOURCE_SET' ? envelope.sourceScope.sourceIds : [undefined];
      for (const sourceId of sources) {
        if (sourceId !== undefined && d.sourceEvidence.inspectSource(sourceId, { limit: 1 })?.source.lifecycleState !== 'ACTIVE')
          throw new AutonomyScopeUnavailable('A selected Source is unavailable');
      }
      if (envelope.publicSearchAuthorization !== null) {
        const search = d.externalSearch.read();
        if (
          search?.state !== 'ACTIVE' ||
          search.authorizationId !== envelope.publicSearchAuthorization.authorizationId ||
          search.generation !== envelope.publicSearchAuthorization.generation ||
          search.scope.publicInputPolicy === undefined ||
          (search.scope.validUntilMs !== null && search.scope.validUntilMs <= Date.now())
        )
          throw new AutonomyScopeUnavailable('The selected public-search permission is no longer current');
      }
      for (const model of envelope.models) {
        const profile = profiles.find((candidate) => candidate.profileId === model.profileId);
        if (profile === undefined) throw new ModelProfileUnknown(model.profileId);
        if (profile.state !== 'active') throw new ModelProfileStateInvalid('Select an active, smoke-verified model');
        for (const purpose of model.purposes) {
          const modelScope = {
            processingLocation: 'REMOTE' as const,
            provider: model.profileId,
            profileGeneration: model.generation,
            modelRole: model.role,
            modelPurpose: purpose,
            destinationFingerprint: modelDestinationFingerprint(profile.destination),
          };
          assertModelProcessingProfile(profiles, exactDataUseScope(modelScope));
          this.grantSourceScopes('MODEL_PROCESSING', userId, exactDataUseScope(modelScope), sources);
        }
      }
      d.evolution.configure({
        commandId: input.commandId,
        expectedRevision: input.expectedProgrammeRevision,
        mode: input.mode,
        remoteAttemptBudget: d.evolution.summary().programmeId === null ? envelope.dailyModelCalls : d.settings.read().remoteAttemptBudget,
        envelope,
        expectedAutonomyRevision: input.expectedRevision,
      });
      const programmeId = d.evolution.summary().programmeId;
      if (programmeId === null) throw new AutonomyScopeUnavailable('Evolution programme is unavailable');
      this.grantSourceScopes('EVOLUTION_ANALYSIS', userId, exactDataUseScope({ operation: programmeId }), sources);
      for (const connection of d.userControl.listAgentConnections())
        d.userControl.setAgentConnectionPreference(
          connection.agentRegistrationId,
          envelope.agentRegistrationIds.includes(connection.agentRegistrationId) ? 'enabled' : 'disabled',
        );
      for (const agent of envelope.agentRegistrationIds) {
        for (const useKind of ['NEW_CONVERSATION_CAPTURE', 'CONVERSATION_HISTORY_READ', 'CONTEXT_DELIVERY'] as const)
          d.dataLifecycle.grantUse({ useKind, userId, scope: exactDataUseScope({ agent }) });
      }
      d.onConfigured?.();
      d.externalSearch.reconcilePublicQueries();
      return this.read();
    });
  }

  private grantSourceScopes(
    useKind: 'MODEL_PROCESSING' | 'EVOLUTION_ANALYSIS',
    userId: string,
    scope: DataUseScope,
    sources: readonly (string | undefined)[],
  ): void {
    const lifecycle = this.dependencies.dataLifecycle;
    for (const grant of lifecycle.listCurrentGrantedGrants(useKind, userId)) {
      if (!dataUseGrantCovers(useKind, { ...grant.scope, source: { mode: 'ANY' } }, scope)) continue;
      const source = grant.scope.source.mode === 'ANY' ? undefined : grant.scope.source.value;
      if (!sources.includes(source)) lifecycle.revokeGrant(grant.permissionId);
    }
    for (const source of sources)
      lifecycle.grantUse({ useKind, userId, scope: { ...scope, source: source === undefined ? { mode: 'ANY' } : { mode: 'EXACT', value: source } } });
  }
}
