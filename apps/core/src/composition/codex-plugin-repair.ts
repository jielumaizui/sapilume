import { join } from 'node:path';
import {
  codexPluginTemplatesDir,
  defaultCodexBridgeMainPath,
} from './paths.js';
import {
  CodexPluginInstaller,
  ProcessCodexCliRunner,
} from '../gateway/local-agent-gateway/codex-plugin-installer.js';
import { MacosCodexPluginProbe } from '../platform/macos-codex-plugin-probe.js';
import type { CodexPluginStatus } from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { config } from '../config.js';

/**
 * Repairs (or installs) the Sapilume Codex plugin inside the given Codex home
 * through the official command surface. The marketplace is rendered under
 * the Sapilume data dir (Sapilume-owned generated content). This is never
 * triggered against the real user profile before F0-12.
 */
export async function repairCodexPlugin(
  codexHome: string,
  sapilumeDataDir: string,
): Promise<CodexPluginStatus> {
  const installer = new CodexPluginInstaller(
    {
      templatesDir: codexPluginTemplatesDir,
      nodePath: process.execPath,
      bridgeMainPath: defaultCodexBridgeMainPath,
    },
    new ProcessCodexCliRunner(config.codexProbeTimeoutMs.value * 10),
  );
  return installer.install(codexHome, join(sapilumeDataDir, 'codex-marketplace'));
}

export async function codexPluginRepairStatus(codexHome: string): Promise<CodexPluginStatus> {
  return new MacosCodexPluginProbe(codexHome).probeCodexPlugin();
}
