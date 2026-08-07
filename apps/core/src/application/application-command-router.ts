import type { Cognition } from '../modules/cognition/cognition.js';
import {
  CognitionCommandInvalid,
  ENABLED_EXPLICIT_COMMAND_KINDS,
  CognitionOperationNotAvailable,
  type CognitionCommandKind,
  type CognitionCommandView,
  type CognitionTargetHint,
  type ExplicitCommandResult,
} from '../modules/cognition/cognition-contract.js';
import type { UserControl } from '../modules/user-control/user-control.js';

/**
 * Application command router (F1-05): the one seam every explicit-command
 * entry point (browser route, Codex MCP, and the F1-06 Hook-detected intent)
 * funnels through into `Cognition.submit`. There is no per-channel pipeline
 * and no transport shortcut that answers early: the interactive wait drives
 * the real owner work and reports only the honest final result or
 * PROCESSING.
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
  readonly projectId: string;
  readonly callerIdempotencyKey: string;
  readonly targetHint: CognitionTargetHint | null;
}

export interface ConnectorCognitionCommandInput {
  readonly kind: CognitionCommandKind;
  readonly commandText: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  /** The Core-resolved cwd hint; never a native session guess. */
  readonly projectCwdHint: string | null;
  readonly callerIdempotencyKey: string;
  readonly targetHint: CognitionTargetHint | null;
}

/** The fixed next-action guidance of the non-success finals (bilingual). */
const FINAL_RESULT_USER_ACTIONS: Partial<
  Record<ExplicitCommandResult, { readonly zh: string; readonly en: string }>
> = {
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
  NEEDS_SCOPE: {
    zh: '先把当前目录或会话绑定到一个项目，然后重试。',
    en: 'Bind the current directory or session to a project, then retry.',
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
      userControl: UserControl;
      /** The bounded interactive wait of one submit (not a tunable owner key). */
      interactiveBudgetMs: number;
    },
  ) {
    if (
      !Number.isSafeInteger(dependencies.interactiveBudgetMs) ||
      dependencies.interactiveBudgetMs < 1
    ) {
      throw new Error('the cognition interactive budget must be a positive safe integer');
    }
  }

  /** Browser entry: the project comes from the validated request body. */
  async submitBrowserCommand(input: BrowserCognitionCommandInput): Promise<CognitionCommandOutcome> {
    this.requireEnabled(input.kind);
    const projectKnown = this.dependencies.userControl
      .listProjects()
      .some((project) => project.projectId === input.projectId);
    if (!projectKnown) {
      throw new CognitionCommandInvalid('the project does not exist');
    }
    const receipt = this.dependencies.cognition.submit({
      kind: input.kind,
      channel: 'BROWSER',
      commandText: input.commandText,
      projectId: input.projectId,
      callerIdempotencyKey: input.callerIdempotencyKey,
      agentRegistrationId: null,
      targetHint: input.targetHint,
    });
    return this.driveAndProject(receipt.operationId);
  }

  /**
   * MCP entry: the project is resolved by the Core from the cwd hint
   * (explicit EvidenceRef or exact quote target the content; the MCP never
   * guesses a native session). An unresolvable project terminates honestly
   * as NEEDS_SCOPE.
   */
  async submitConnectorCommand(
    input: ConnectorCognitionCommandInput,
  ): Promise<CognitionCommandOutcome> {
    this.requireEnabled(input.kind);
    const resolution = this.dependencies.userControl.resolveAgentProject({
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      cwd: input.projectCwdHint ?? undefined,
    });
    const projectId =
      resolution.outcome === 'EXACT' || resolution.outcome === 'AUTHORIZED_DEFAULT'
        ? resolution.projectId
        : null;
    const receipt = this.dependencies.cognition.submit({
      kind: input.kind,
      channel: 'MCP',
      commandText: input.commandText,
      projectId,
      callerIdempotencyKey: input.callerIdempotencyKey,
      agentRegistrationId: input.agentRegistrationId,
      targetHint: input.targetHint,
    });
    return this.driveAndProject(receipt.operationId);
  }

  /**
   * MCP status: the operation must belong to a command of the calling Agent
   * registration; anything else is indistinguishable from unknown.
   */
  connectorCommandStatus(
    operationId: string,
    agentRegistrationId: string,
  ): CognitionCommandOutcome | null {
    const view = this.dependencies.cognition.commandView(operationId);
    if (
      view === null ||
      view.channel === 'BROWSER' ||
      this.commandAgentRegistrationId(view.commandId) !== agentRegistrationId
    ) {
      return null;
    }
    return this.toOutcome(view);
  }

  /** Browser status-by-replay: the command id belongs to the replayed key. */
  browserCommandStatus(operationId: string): CognitionCommandOutcome | null {
    const view = this.dependencies.cognition.commandView(operationId);
    return view === null ? null : this.toOutcome(view);
  }

  private commandAgentRegistrationId(commandId: string): string | null {
    return this.dependencies.cognition.commandAgentRegistrationId(commandId);
  }

  private requireEnabled(kind: CognitionCommandKind): void {
    if (!ENABLED_EXPLICIT_COMMAND_KINDS.includes(kind as never)) {
      throw new CognitionOperationNotAvailable(kind);
    }
  }

  private async driveAndProject(operationId: string): Promise<CognitionCommandOutcome> {
    await this.dependencies.cognition.driveInteractive(
      operationId,
      Date.now() + this.dependencies.interactiveBudgetMs,
    );
    const view = this.dependencies.cognition.commandView(operationId);
    if (view === null) {
      throw new CognitionCommandInvalid('the submitted operation has no command record');
    }
    // The synchronous response is the one proactive delivery of this final.
    if (view.finalResult !== null && !view.notificationDelivered) {
      this.dependencies.cognition.markNotificationDelivered(view.commandId);
    }
    return this.toOutcome(view);
  }

  private toOutcome(view: CognitionCommandView): CognitionCommandOutcome {
    const userAction =
      view.finalResult === null ? null : (FINAL_RESULT_USER_ACTIONS[view.finalResult] ?? null);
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
