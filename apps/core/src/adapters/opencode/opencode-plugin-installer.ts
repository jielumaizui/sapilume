import { join } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import type { NativeUnlinkIntent } from '@sapilume/agent-connector-bridge/secure-native-files';
import { OPENCODE_INSTALLATION_ID_FILENAME, OPENCODE_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/opencode-connector-extension-contract';
import {
  isOpenCodePluginExpectationAbsolute,
  isSapilumeOpenCodePluginSource,
  OPENCODE_PLUGIN_FILENAME,
  type OpenCodePluginExpectation,
  openCodePluginSource,
} from './opencode-plugin-definition.js';
import { FileOpenCodePluginProbe } from './opencode-plugin-probe.js';

export class OpenCodePluginInstallFailed extends Error {
  readonly code = 'OPENCODE_PLUGIN_INSTALL_FAILED';

  constructor(detail: string, options?: ErrorOptions) {
    super(`Sapilume OpenCode plugin installation failed: ${detail}`, options);
  }
}

function optionalRegularFile(path: string, maxBytes: number): string | null {
  try {
    return readUtf8RegularFileNoFollow(path, maxBytes).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

interface ExistingInstallationId {
  readonly value: string;
  readonly content: string;
}

function existingInstallationId(path: string): ExistingInstallationId | null {
  const content = optionalRegularFile(path, 4 * 1024);
  if (content === null) return null;
  const value = content.trim();
  if (!OPENCODE_INSTALLATION_ID_PATTERN.test(value)) {
    throw new OpenCodePluginInstallFailed(`installation identity is not Sapilume-owned: ${path}`);
  }
  return { value, content };
}

/** Owns exactly the documented global OpenCode plugin entry and its stable identity. */
export class OpenCodePluginInstaller {
  constructor(
    private readonly configDir: string,
    private readonly expectation: OpenCodePluginExpectation,
  ) {}

  pluginDir(): string {
    return join(this.configDir, 'plugins');
  }

  pluginPath(): string {
    return join(this.pluginDir(), OPENCODE_PLUGIN_FILENAME);
  }

  installationIdPath(): string {
    return join(this.pluginDir(), OPENCODE_INSTALLATION_ID_FILENAME);
  }

  private expectedDefinition(): OpenCodePluginExpectation {
    return { ...this.expectation, installationIdPath: this.installationIdPath() };
  }

  pluginDefinition(): Readonly<{ path: string; content: string }> {
    return Object.freeze({ path: this.pluginPath(), content: openCodePluginSource(this.expectedDefinition()) });
  }

  installationIdentityDefinition(): Readonly<{ path: string; content: string }> {
    return Object.freeze({
      path: this.installationIdPath(),
      content: `${this.expectedDefinition().installationId}\n`,
    });
  }

  applyPluginDefinition(): void {
    const expected = this.expectedDefinition();
    if (!isOpenCodePluginExpectationAbsolute(expected)) {
      throw new OpenCodePluginInstallFailed('plugin expectation requires absolute runtime paths');
    }
    ensureNonSymlinkDirectory(this.configDir);
    ensureNonSymlinkDirectory(this.pluginDir());
    const definition = this.pluginDefinition();
    const current = optionalRegularFile(definition.path, 64 * 1024);
    if (current !== null && !isSapilumeOpenCodePluginSource(current, expected)) {
      throw new OpenCodePluginInstallFailed(`refusing to overwrite non-Sapilume plugin entry: ${definition.path}`);
    }
    createUtf8RegularFileIfMissingOrExact(definition.path, definition.content);
  }

  applyInstallationIdentity(): void {
    ensureNonSymlinkDirectory(this.configDir);
    ensureNonSymlinkDirectory(this.pluginDir());
    const definition = this.installationIdentityDefinition();
    const existing = existingInstallationId(definition.path);
    if (existing !== null && existing.content !== definition.content) {
      throw new OpenCodePluginInstallFailed(`installation identity differs from this Sapilume data directory: ${definition.path}`);
    }
    createUtf8RegularFileIfMissingOrExact(definition.path, definition.content);
  }

  queryPluginDefinition(): boolean {
    const definition = this.pluginDefinition();
    const current = optionalRegularFile(definition.path, 64 * 1024);
    if (current !== null && current !== definition.content) throw new OpenCodePluginInstallFailed(`plugin entry is not Sapilume-owned: ${definition.path}`);
    return current !== null;
  }

  queryInstallationIdentity(): boolean {
    const definition = this.installationIdentityDefinition();
    const current = optionalRegularFile(definition.path, 4 * 1024);
    if (current !== null && current !== definition.content) throw new OpenCodePluginInstallFailed(`installation identity differs: ${definition.path}`);
    return current !== null;
  }

  removePluginDefinition(intent?: NativeUnlinkIntent): void {
    const definition = this.pluginDefinition();
    const current = optionalRegularFile(definition.path, 64 * 1024);
    if (current !== null) removeUtf8RegularFileIfExact(definition.path, definition.content, intent);
  }

  removeInstallationIdentity(intent?: NativeUnlinkIntent): void {
    const definition = this.installationIdentityDefinition();
    const current = optionalRegularFile(definition.path, 4 * 1024);
    if (current !== null) removeUtf8RegularFileIfExact(definition.path, definition.content, intent);
  }

  async installOrRepair(): Promise<string> {
    let removeCreatedPlugin = false;
    let removeCreatedIdentity = false;
    try {
      const expected = this.expectedDefinition();
      if (!isOpenCodePluginExpectationAbsolute(expected)) {
        throw new OpenCodePluginInstallFailed('plugin expectation requires absolute runtime paths');
      }
      const identityPresent = this.queryInstallationIdentity();
      const pluginPresent = this.queryPluginDefinition();
      removeCreatedPlugin = !pluginPresent;
      this.applyPluginDefinition();
      removeCreatedIdentity = !identityPresent;
      this.applyInstallationIdentity();
      const observed = await new FileOpenCodePluginProbe(this.pluginDir(), {
        ...expected,
        installationIdPath: this.installationIdPath(),
      }).probeOpenCodePlugin();
      if (!observed.configured || observed.definitionDigest === null || observed.error !== null) {
        throw new OpenCodePluginInstallFailed(observed.error ?? 'the written plugin entry could not be verified');
      }
      return expected.installationId;
    } catch (error) {
      const rollbackFailures: unknown[] = [];
      if (removeCreatedIdentity) {
        try {
          this.removeInstallationIdentity();
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (removeCreatedPlugin) {
        try {
          this.removePluginDefinition();
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (rollbackFailures.length > 0) {
        const failure = new AggregateError([error, ...rollbackFailures], 'installation failed and created objects could not be rolled back');
        throw new OpenCodePluginInstallFailed(failure.message, process.platform === 'win32' ? { cause: failure } : undefined);
      }
      if (error instanceof OpenCodePluginInstallFailed) throw error;
      throw new OpenCodePluginInstallFailed(
        error instanceof Error ? error.message : String(error),
        process.platform === 'win32' ? { cause: error } : undefined,
      );
    }
  }

  uninstall(): void {
    try {
      this.queryPluginDefinition();
      this.queryInstallationIdentity();
      this.removeInstallationIdentity();
      this.removePluginDefinition();
      const residual = this.residue();
      if (residual.length > 0) throw new OpenCodePluginInstallFailed(`uninstall left Sapilume-owned residue: ${residual.join(', ')}`);
    } catch (error) {
      if (error instanceof OpenCodePluginInstallFailed) throw error;
      throw new OpenCodePluginInstallFailed(
        error instanceof Error ? error.message : String(error),
        process.platform === 'win32' ? { cause: error } : undefined,
      );
    }
  }

  residue(): readonly string[] {
    const residual: string[] = [];
    try {
      const pluginPath = this.pluginPath();
      const identityPath = this.installationIdPath();
      const identity = existingInstallationId(identityPath);
      const source = optionalRegularFile(pluginPath, 64 * 1024);
      if (source === null && identity === null) return residual;
      if (source === null || identity === null) {
        throw new OpenCodePluginInstallFailed('plugin entry and installation identity must both be present before checking residue');
      }
      if (identity.value !== this.expectedDefinition().installationId) {
        throw new OpenCodePluginInstallFailed(`installation identity differs from this Sapilume data directory: ${identityPath}`);
      }
      if (!isSapilumeOpenCodePluginSource(source, this.expectedDefinition())) {
        throw new OpenCodePluginInstallFailed(`plugin entry is not Sapilume-owned: ${pluginPath}`);
      }
      residual.push(OPENCODE_PLUGIN_FILENAME, OPENCODE_INSTALLATION_ID_FILENAME);
      return residual;
    } catch (error) {
      if (error instanceof OpenCodePluginInstallFailed) throw error;
      throw new OpenCodePluginInstallFailed(
        error instanceof Error ? error.message : String(error),
        process.platform === 'win32' ? { cause: error } : undefined,
      );
    }
  }
}
