import { z } from 'zod';
import {
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  validCognitionGuidance,
  type CognitionModelCallOptions,
} from '../../modules/cognition/cognition-model-port.js';
import { assertRemoteModelTransportConfig, type RemoteModelTransportConfig } from '../remote-model/remote-model-transport.js';

import { postLlmJson, type LlmConnectionOptions, type LlmJsonRequest } from '../remote-model/llm-json-client.js';

const GuidanceProposalSchema = z
  .object({
    guidanceText: z.string().min(1).refine(validCognitionGuidance),
    signalIds: z.array(z.string().min(1).max(256)).min(3).max(8),
    issueFamily: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
    prediction: z.string().min(1).max(512),
    risk: z.string().min(1).max(512),
    rationale: z.string().min(1).max(512),
  })
  .strict();

export type GuidanceProposal = z.infer<typeof GuidanceProposalSchema>;

export interface GuidanceTrainingUnit {
  readonly signalId: string;
  readonly groupId: string;
  readonly correctionText: string;
}

export interface GuidanceProposalAdapterConfig extends RemoteModelTransportConfig, LlmConnectionOptions {
  readonly modelId: string;
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
}

/** The EV producer uses the shared transport and only explicitly authorized correction text. */
export class GuidanceJsonProposalAdapter {
  constructor(private readonly config: GuidanceProposalAdapterConfig) {
    assertRemoteModelTransportConfig(config);
  }

  async propose(
    units: readonly GuidanceTrainingUnit[],
    options: CognitionModelCallOptions,
  ): Promise<{ readonly proposal: GuidanceProposal; readonly httpAttempts: number }> {
    if (
      units.length < 3 ||
      units.length > 8 ||
      new Set(units.map((unit) => unit.groupId)).size < 2 ||
      new Set(units.map((unit) => unit.signalId)).size !== units.length ||
      units.some((unit) => !unit.signalId || !unit.groupId || !unit.correctionText || [...unit.correctionText].length > 4000)
    )
      throw new TypeError('the correction training cut is invalid');
    const body: LlmJsonRequest = {
      model: this.config.modelId,
      outputTokens: this.config.outputBudgetTokens,
      schema: { name: 'sapilume_guidance_proposal', schema: z.toJSONSchema(GuidanceProposalSchema) },
      messages: [
        {
          role: 'system',
          content: [
            'Derive one short, plain guidance for Sapilume Cognition interpretation from the supplied user corrections.',
            'Keep fixed schema, reference, time, permission and admission rules authoritative.',
            'Return only JSON with guidanceText, signalIds, issueFamily, prediction, risk and rationale.',
            'Cite only supplied signal IDs. Do not include private examples in the rationale.',
          ].join(' '),
        },
        { role: 'user', content: JSON.stringify(units) },
      ],
    };
    let actualAttempts = 0;
    const observed: CognitionModelCallOptions = {
      ...options,
      attempt: {
        async beforeSend(reservation) {
          await options.attempt?.beforeSend(reservation);
          actualAttempts += 1;
        },
        settle(result) {
          options.attempt?.settle(result);
        },
      },
    };
    for (let remaining = 3; remaining > 0; remaining -= 1) {
      let envelope: Awaited<ReturnType<typeof postLlmJson>>;
      try {
        envelope = await postLlmJson(this.config, body, observed, this.config.inputBudgetTokens);
      } catch (error) {
        if (error instanceof CognitionModelTransientFailure && remaining > 1) continue;
        if (error instanceof CognitionModelPermanentFailure) {
          throw new CognitionModelPermanentFailure(error.code, error.message, error.httpStatus, actualAttempts);
        }
        if (error instanceof CognitionModelTransientFailure) {
          throw new CognitionModelTransientFailure(error.code, error.message, error.httpStatus, actualAttempts);
        }
        throw error;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(envelope.content);
      } catch {
        throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'the guidance proposal was not JSON', null, actualAttempts);
      }
      const proposal = GuidanceProposalSchema.safeParse(payload);
      const inputIds = new Set(units.map((unit) => unit.signalId));
      if (
        !proposal.success ||
        new Set(proposal.data.signalIds).size !== proposal.data.signalIds.length ||
        proposal.data.signalIds.some((id) => !inputIds.has(id))
      ) {
        throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'the guidance proposal failed its schema or source binding', null, actualAttempts);
      }
      return { proposal: proposal.data, httpAttempts: actualAttempts };
    }
    throw new CognitionModelTransientFailure('MODEL_HTTP_TRANSIENT', 'proposal attempt budget exhausted', null, actualAttempts);
  }
}
