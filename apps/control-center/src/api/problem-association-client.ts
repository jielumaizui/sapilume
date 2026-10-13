import { ProblemEpisodePageSchema, ProblemAssociationReceiptSchema, type CorrectProblemAssociation } from '@sapilume/core/control-center/capability-contract';
import { browserSessionTransport as transport, queryOf } from './transport';

export const problemAssociationClient = {
  list(problemId: string, after: { createdAtMs: number; episodeId: string } | null = null, signal?: AbortSignal) {
    return transport.read(
      ProblemEpisodePageSchema,
      `/api/v1/problems/${encodeURIComponent(problemId)}/episodes`,
      after === null ? undefined : queryOf({ beforeCreatedAtMs: after.createdAtMs, beforeEpisodeId: after.episodeId }),
      signal,
    );
  },
  correct(input: CorrectProblemAssociation) {
    return transport.enqueueCommand(`problem-association:${input.episodeId}`, async () =>
      ProblemAssociationReceiptSchema.parse(await transport.command('/api/v1/problem-episodes/association-corrections', input)),
    );
  },
};
