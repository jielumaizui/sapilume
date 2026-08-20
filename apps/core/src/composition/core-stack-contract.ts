import type { CodexInstallationProbe, CodexPluginProbe } from '../adapters/codex/codex-observation.js';
import type { CodexHistorySource } from '../adapters/codex/codex-conversation-history-reader.js';
import type { ClaudeCodeHookProbe, ClaudeCodeInstallationProbe } from '../adapters/claude-code/claude-code-observation.js';
import type { ClaudeCodeHistorySource } from '../adapters/claude-code/claude-code-conversation-history-reader.js';
import type { ClineInstallationProbe, ClinePluginProbe } from '../adapters/cline/cline-observation.js';
import type { ClineHistorySource } from '../adapters/cline/cline-conversation-history-reader.js';
import type { HermesInstallationProbe, HermesPluginProbe } from '../adapters/hermes/hermes-observation.js';
import type { HermesHistorySource } from '../adapters/hermes/hermes-conversation-history-reader.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from '../adapters/openclaw/openclaw-observation.js';
import type { OpenClawHistorySource } from '../adapters/openclaw/openclaw-conversation-history-reader.js';
import type { OpenCodeInstallationProbe, OpenCodePluginProbe } from '../adapters/opencode/opencode-observation.js';
import type { OpenCodeHistorySource } from '../adapters/opencode/opencode-conversation-history-reader.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { ModelTransport } from '../adapters/cognition-model/openai-compatible-adapter.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import type { OnlineDiagnosticLifecycle } from '../support/diagnostics-read-model.js';

/** Explicit construction inputs for the one rebuildable database-bound stack. */
export interface CoreStackDeps {
  readonly database: SqliteDatabase;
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
}
