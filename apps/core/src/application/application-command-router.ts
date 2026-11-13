import { setTimeout as wait } from 'node:timers/promises';
import { config } from '../config.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import {
  CognitionCommandInvalid,
  type CognitionCommandKind,
  type CognitionCommandView,
  type CognitionModelPurpose,
  type CognitionTargetHint,
  type ExplicitCommandResult,
} from '../modules/cognition/cognition-contract.js';
import type { OwnerWorkLane } from '../support/durable-work/owner-work-contract.js';
import type { CognitionForegroundPublisher } from './cognition-foreground-publisher.js';

/**
 * Application command router (F1-05): the one seam every explicit-command
 * entry point (browser route and Agent-adapter detected intent)
 * funnels through into `Cognition.submit`. There is no per-channel pipeline.
 * The existing MODEL lane executes owner work. The interactive wait reads
 * that operation and reports its final result or PROCESSING.
 */

export interface CognitionCommandOutcome {
  readonly outcome: 'FINAL' | 'PROCESSING';
  readonly operationId: string;
  readonly commandId: string;
  readonly finalResult: ExplicitCommandResult | null;
  readonly cognitionId: string | null;
  readonly detailCode: string | null;
  /** Bilingual next action for the non-success finals; null otherwise. */
  readonly userAction: { readonly zh: string; readonly en: string } | null;
}

export interface BrowserCognitionCommandInput {
  readonly kind: CognitionCommandKind;
  readonly commandText: string;
  readonly callerIdempotencyKey: string;
  readonly targetHint: CognitionTargetHint | null;
  readonly useForEvolution?: boolean;
  readonly modelPurpose?: CognitionModelPurpose;
}

export interface ConnectorCognitionCommandInput {
  readonly kind: CognitionCommandKind;
  readonly commandText: string;
  readonly agentRegistrationId: string;
  readonly callerIdempotencyKey: string;
  readonly targetHint: CognitionTargetHint | null;
}

export interface ForegroundWorkScheduler {
  withForegroundPriority<T>(operation: () => Promise<T>): Promise<T>;
  wake(lane: OwnerWorkLane): void;
}

/** The fixed next-action guidance of the non-success finals (bilingual). */
const FINAL_RESULT_USER_ACTIONS: Partial<Record<ExplicitCommandResult, { readonly zh: string; readonly en: string }>> = {
  MODEL_SETUP_REQUIRED: {
    zh: '打开「设置」完成模型验证与激活，然后重试这条命令。',
    en: 'Open Settings to verify and activate a model, then retry the command.',
  },
  MODEL_PERMISSION_REQUIRED: {
    zh: '打开「数据与隐私」为这个模型授予精确范围，然后重试。',
    en: 'Open Data & Privacy to grant the exact scope for this model, then retry.',
  },
  CONFLICT_RETRY_REQUIRED: {
    zh: '读取最新的认知状态后，显式重试这条命令。',
    en: 'Reload the latest cognition state, then explicitly retry the command.',
  },
  NEEDS_TARGET: {
    zh: '选中一段明确的内容，或引用一句唯一的原文后重试。',
    en: 'Target an exact span or a unique quote of the content, then retry.',
  },
  REFUSED: {
    zh: '相关内容已被删除；这条命令不会重放。',
    en: 'The referenced content has been deleted; this command is not replayable.',
  },
};

export class ApplicationCommandRouter {
  constructor(
    private readonly dependencies: {
      cognition: Cognition;
      foregroundPublisher: CognitionForegroundPublisher;
      foregroundWork: ForegroundWorkScheduler;
      /** The bounded interactive wait of one submit (not a tunable owner key). */
      interactiveBudgetMs: number;
    },
  ) {
    if (!Number.isSafeInteger(dependencies.interactiveBudgetMs) || dependencies.interactiveBudgetMs < 1) {
      throw new Error('the cognition interactive budget must be a positive safe integer');
    }
  }

  /** Browser entry into the one UserCognitionSpace. */
  async submitBrowserCommand(input: BrowserCognitionCommandInput): Promise<CognitionCommandOutcome> {
    return this.dependencies.foregroundWork.withForegroundPriority(async () => {
      const admitted = await this.dependencies.foregroundPublisher.admit({
        kind: input.kind,
        channel: 'BROWSER',
        commandText: input.commandText,
        callerIdempotencyKey: input.callerIdempotencyKey,
        agentRegistrationId: null,
        targetHint: input.targetHint,
        useForEvolution: input.useForEvolution ?? false,
        modelPurpose: input.modelPurpose ?? 'COGNITION_INTERPRETATION',
      });
      return this.waitAndProject(admitted.operationId);
    });
  }

  /**
   * MCP entry: explicit EvidenceRef or exact quote targets content globally;
   * the MCP never guesses a native session or creates another scope owner.
   */
  async submitConnectorCommand(input: ConnectorCognitionCommandInput): Promise<CognitionCommandOutcome> {
    return this.dependencies.foregroundWork.withForegroundPriority(async () => {
      const admitted = await this.dependencies.foregroundPublisher.admit({
        kind: input.kind,
        channel: 'MCP',
        commandText: input.commandText,
        callerIdempotencyKey: input.callerIdempotencyKey,
        agentRegistrationId: input.agentRegistrationId,
        targetHint: input.targetHint,
        modelPurpose: 'COGNITION_INTERPRETATION',
      });
      return this.waitAndProject(admitted.operationId);
    });
  }

  /**
   * MCP status: the operation must belong to a command of the calling Agent
   * registration; anything else is indistinguishable from unknown.
   */
  connectorCommandStatus(operationId: string, agentRegistrationId: string): CognitionCommandOutcome | null {
    const view = this.dependencies.cognition.commandView(operationId);
    if (view === null || view.channel === 'BROWSER' || this.commandAgentRegistrationId(view.commandId) !== agentRegistrationId) {
      return null;
    }
    return this.toOutcome(view);
  }

  browserCommandReceipt(callerIdempotencyKey: string): CognitionCommandOutcome | null {
    const view = this.dependencies.cognition.commandViewByIdempotency('BROWSER', callerIdempotencyKey);
    return view === null ? null : this.toOutcome(view);
  }

  private commandAgentRegistrationId(commandId: string): string | null {
    return this.dependencies.cognition.commandAgentRegistrationId(commandId);
  }

  private async waitAndProject(operationId: string): Promise<CognitionCommandOutcome> {
    const deadlineMs = performance.now() + this.dependencies.interactiveBudgetMs;
    let view = this.dependencies.cognition.commandView(operationId);
    while (view !== null && view.finalResult === null && performance.now() < deadlineMs) {
      if (view.state === 'retry_pending' || view.state === 'waiting_for_evidence') break;
      this.dependencies.foregroundWork.wake('MODEL');
      await wait(Math.max(1, Math.min(config.cognitionCommandStatusPollIntervalMs.value, deadlineMs - performance.now())));
      view = this.dependencies.cognition.commandView(operationId);
    }
    if (view === null) {
      throw new CognitionCommandInvalid('the submitted operation has no command record');
    }
    // The synchronous response is the one proactive delivery of this final.
    if (view.finalResult !== null && !view.notificationDelivered) {
      await this.dependencies.foregroundPublisher.markNotificationDelivered(view.commandId);
    }
    return this.toOutcome(view);
  }

  private toOutcome(view: CognitionCommandView): CognitionCommandOutcome {
    const userAction =
      view.finalDetailCode === 'JUDGMENT_STANDARD_CORRECTION_REQUIRED'
        ? { zh: '请使用判断标准编辑器修订这条结构化标准。', en: 'Use the judgment standard editor to revise this structured standard.' }
        : view.finalResult === null
          ? null
          : (FINAL_RESULT_USER_ACTIONS[view.finalResult] ?? null);
    return {
      outcome: view.finalResult === null ? 'PROCESSING' : 'FINAL',
      operationId: view.operationId,
      commandId: view.commandId,
      finalResult: view.finalResult,
      cognitionId: view.finalCognitionId,
      detailCode: view.finalDetailCode,
      userAction,
    };
  }
}
