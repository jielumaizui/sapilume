import type { ClaudeCodeHistorySource } from '../adapters/claude-code/claude-code-conversation-history-reader.js';
import type { ClaudeCodeHookProbe, ClaudeCodeInstallationProbe } from '../adapters/claude-code/claude-code-observation.js';
import type { ClineHistorySource } from '../adapters/cline/cline-conversation-history-reader.js';
import type { ClineInstallationProbe, ClinePluginProbe } from '../adapters/cline/cline-observation.js';
import type { CodexHistorySource } from '../adapters/codex/codex-conversation-history-reader.js';
import type { CodexInstallationProbe, CodexPluginProbe } from '../adapters/codex/codex-observation.js';
import type { ModelTransport } from '../adapters/cognition-model/openai-compatible-adapter.js';
import type { HermesHistorySource } from '../adapters/hermes/hermes-conversation-history-reader.js';
import type { HermesInstallationProbe, HermesPluginProbe } from '../adapters/hermes/hermes-observation.js';
import type { OpenClawHistorySource } from '../adapters/openclaw/openclaw-conversation-history-reader.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from '../adapters/openclaw/openclaw-observation.js';
import type { OpenCodeHistorySource } from '../adapters/opencode/opencode-conversation-history-reader.js';
import type { OpenCodeInstallationProbe, OpenCodePluginProbe } from '../adapters/opencode/opencode-observation.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { OnlineDiagnosticLifecycle } from '../support/diagnostics-read-model.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import type { CoreStackLifecycle } from './core-stack-lifecycle.js';
import type { PortableArchiveExportCoordinator } from './portable-archive-export.js';
import type { PortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import type { ReadModelPublicationStrategy } from './read-model-publication.js';

interface AsyncClosable {
  close(): Promise<void>;
}

interface AsyncStoppable {
  stop(): Promise<void>;
}

/** The sole shared seam needed to inject the Windows lifecycle owner. */
export interface CoreStackLifecycleFactoryInput {
  readonly database: SqliteDatabase;
  readonly durableWorkRunner: DurableWorkRunner;
  readonly portableArchive: PortableArchiveExportCoordinator;
  readonly humanReadableExport: AsyncStoppable;
  readonly context: AsyncClosable;
  readonly officeParsePool: AsyncClosable;
}

export type CoreStackLifecycleFactory = (input: CoreStackLifecycleFactoryInput) => CoreStackLifecycle;

/** Explicit construction inputs for the one rebuildable database-bound stack. */
export interface CoreStackDeps {
  readonly database: SqliteDatabase;
  readonly portableArchivePlatformPolicy: PortableArchivePlatformPolicy;
  readonly readModelPublication: ReadModelPublicationStrategy;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly installationId: string;
  readonly requestedDataDir: string;
  readonly databasePath: string;
  readonly diagnosticsLifecycle?: OnlineDiagnosticLifecycle | undefined;
  readonly credentials: SecureCredentialStore;
  readonly codexProbe?: CodexInstallationProbe | undefined;
  readonly codexPluginProbe?: CodexPluginProbe | undefined;
  readonly claudeCodeProbe?: ClaudeCodeInstallationProbe | undefined;
  readonly claudeCodeHookProbe?: ClaudeCodeHookProbe | undefined;
  readonly openCodeProbe?: OpenCodeInstallationProbe | undefined;
  readonly openCodePluginProbe?: OpenCodePluginProbe | undefined;
  readonly hermesProbe?: HermesInstallationProbe | undefined;
  readonly hermesPluginProbe?: HermesPluginProbe | undefined;
  readonly clineProbe?: ClineInstallationProbe | undefined;
  readonly clinePluginProbe?: ClinePluginProbe | undefined;
  readonly openClawProbe?: OpenClawInstallationProbe | undefined;
  readonly openClawPluginProbe?: OpenClawPluginProbe | undefined;
  /** Additional isolated readers used by test compositions. */
  readonly conversationHistoryReaders?: readonly ConversationHistoryReader[] | undefined;
  /** Isolated native-history sources used only by test compositions. */
  readonly codexHistorySource?: CodexHistorySource | undefined;
  readonly claudeCodeHistorySource?: ClaudeCodeHistorySource | undefined;
  readonly openCodeHistorySource?: OpenCodeHistorySource | undefined;
  readonly hermesHistorySource?: HermesHistorySource | undefined;
  readonly clineHistorySource?: ClineHistorySource | undefined;
  readonly openClawHistorySource?: OpenClawHistorySource | undefined;
  /** Production uses global fetch; the loopback HTTPS harness injects this seam. */
  readonly modelTransport?: ModelTransport | undefined;
  /** Platform composition owns lifecycle capabilities; the shared stack never downcasts its database. */
  readonly createLifecycle?: CoreStackLifecycleFactory | undefined;
}
