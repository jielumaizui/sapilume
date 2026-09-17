import { z } from 'zod';
import {
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  validCognitionGuidance,
  type CognitionModelCallOptions,
} from '../../modules/cognition/cognition-model-port.js';
import {
  assertOpenAiCompatibleTransportConfig,
  postOpenAiCompatibleJson,
  type OpenAiCompatibleTransportConfig,
} from '../remote-model/openai-compatible-transport.js';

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

export interface GuidanceProposalAdapterConfig extends OpenAiCompatibleTransportConfig {
  readonly modelId: string;
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
}

/** The EV producer uses the shared transport and only explicitly authorized correction text. */
export class OpenAiCompatibleGuidanceProposalAdapter {
  constructor(private readonly config: GuidanceProposalAdapterConfig) {
    assertOpenAiCompatibleTransportConfig(config);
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
    const body = {
      model: this.config.modelId,
      temperature: 0,
      max_tokens: this.config.outputBudgetTokens,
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
        async beforeSend() {
          await options.attempt?.beforeSend();
          actualAttempts += 1;
        },
        settle(result) {
          options.attempt?.settle(result);
        },
      },
    };
    for (let remaining = 3; remaining > 0; remaining -= 1) {
      let envelope: unknown;
      try {
        envelope = await postOpenAiCompatibleJson(this.config, body, observed, this.config.inputBudgetTokens);
      } catch (error) {
        if (error instanceof CognitionModelTransientFailure && remaining > 1) continue;
        throw error;
      }
      const parsedEnvelope = z
        .object({
          model: z.string().min(1),
          choices: z
            .array(z.object({ message: z.object({ content: z.string() }) }))
            .min(1)
            .max(8),
        })
        .safeParse(envelope);
      if (!parsedEnvelope.success || parsedEnvelope.data.model !== this.config.modelId) {
        throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'the proposal model identity or envelope is invalid', null, actualAttempts);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(parsedEnvelope.data.choices[0]!.message.content);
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
