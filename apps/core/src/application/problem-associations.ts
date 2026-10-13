import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteCognitionProblemStore } from '../adapters/sqlite/cognition-problem-store.js';
import { readProblemAssociationReceipt, listProblemEpisodeAssociations } from '../adapters/sqlite/problem-episode-associations.js';
import { CorrectProblemAssociationSchema, type CorrectProblemAssociation } from '../modules/cognition/problem-association.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';

/** User commands coordinate the existing CG association owner and exact SE USER capture. */
export class ProblemAssociations {
  constructor(
    private readonly dependencies: {
      readonly db: SqliteDatabase;
      readonly problems: SqliteCognitionProblemStore;
      readonly sourceEvidence: SourceEvidence;
      readonly dataLifecycle: DataLifecycle;
      readonly userId: () => string;
    },
  ) {}

  list(problemId: string, after: { createdAtMs: number; episodeId: string } | null) {
    const { problems, db, userId } = this.dependencies;
    return problems.find(problemId, userId()) === null ? null : listProblemEpisodeAssociations(db, problemId, after);
  }

  correct(raw: CorrectProblemAssociation) {
    const input = CorrectProblemAssociationSchema.parse(raw);
    const { db, problems, sourceEvidence, dataLifecycle } = this.dependencies;
    const userId = this.dependencies.userId();
    const commandId = createHash('sha256')
      .update(canonicalJsonScj1(['PROBLEM_ASSOCIATION_V1', userId, 'WORKSHOP', input.requestId]))
      .digest('hex');
    const fingerprint = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
    return db.transaction(() => {
      const prior = readProblemAssociationReceipt(db, commandId);
      if (prior !== null) {
        const source = sourceEvidence.runFeedback.findCommand(userId, commandId);
        if (source?.typedKind !== 'PROBLEM_ASSOCIATION_V1' || source.fingerprint !== fingerprint || source.record.lifecycleState !== 'ACTIVE')
          throw new Error('PROBLEM_ASSOCIATION_REQUEST_CONFLICT');
        return prior;
      }
      const from = problems.find(input.fromProblemId, userId),
        to = problems.find(input.toProblemId, userId);
      const episode = db.get<{ revision: number; execution_id: string | null; execution_state: string | null; execution_user_id: string | null }>(
        `SELECT episode.revision, episode.execution_id, execution.state AS execution_state, execution.user_id AS execution_user_id
         FROM cg_problem_episodes AS episode LEFT JOIN ac_executions AS execution ON execution.execution_id = episode.execution_id
         WHERE episode.episode_id = ? AND episode.problem_id = ?`,
        input.episodeId,
        input.fromProblemId,
      );
      if (from === null || to === null || from.status === 'CLOSED' || to.status === 'CLOSED' || from.problemId === to.problemId || episode === undefined)
        throw new Error('PROBLEM_ASSOCIATION_TARGET_UNAVAILABLE');
      if (
        from.revision !== input.expectedFromProblemRevision ||
        to.revision !== input.expectedToProblemRevision ||
        episode.revision !== input.expectedEpisodeRevision
      )
        throw new Error('PROBLEM_ASSOCIATION_REVISION_CONFLICT');
      if (
        episode.execution_id !== null &&
        (episode.execution_user_id !== userId || !['SUCCEEDED', 'FAILED', 'CANCELLED', 'INVALIDATED'].includes(episode.execution_state ?? ''))
      )
        throw new Error('PROBLEM_ASSOCIATION_EXECUTION_NOT_TERMINAL');
      const sourceId = sourceEvidence.runFeedback.allocateSourceId();
      const scope = exactDataUseScope({ source: sourceId, operation: commandId });
      const grant = dataLifecycle.grantUse({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
      const eligibility = dataLifecycle.checkEligibility({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
      if (
        !eligibility.matchedGrants.some((item) => item.permissionId === grant.permissionId && item.generation === grant.generation) ||
        dataLifecycle.deletionBarrierFor('source', sourceId) !== null
      )
        throw new Error('PROBLEM_ASSOCIATION_CAPTURE_DENIED');
      const { record } = sourceEvidence.runFeedback.record({
        sourceId,
        userId,
        commandId,
        text: input.explanation,
        permissionGeneration: grant.generation,
        fingerprint,
        problemAssociationCommandId: commandId,
      });
      return problems.correctAssociation(
        input,
        commandId,
        {
          sourceId: record.sourceId,
          sourceRevisionId: record.sourceRevisionId,
          evidenceSpanId: record.evidenceSpanId,
        },
        Date.now(),
      );
    });
  }
}
