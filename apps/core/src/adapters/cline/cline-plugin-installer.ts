import { dirname, join } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import type { NativeUnlinkIntent } from '@sapilume/agent-connector-bridge/secure-native-files';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import {
  CLINE_PLUGIN_FILENAME,
  CLINE_SESSION_SHUTDOWN_HOOK_FILENAME,
  type ClinePluginExpectation,
  clinePluginSource,
  clineSessionShutdownHookSource,
  isClinePluginExpectationAbsolute,
} from './cline-plugin-definition.js';
import { FileClinePluginProbe } from './cline-plugin-probe.js';

export class ClinePluginInstallFailed extends Error {
  readonly code = 'CLINE_PLUGIN_INSTALL_FAILED';
  constructor(detail: string, options?: ErrorOptions) {
    super(`Sapilume Cline plugin installation failed: ${detail}`, options);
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

/** Owns only Sapilume's exact entry and identity in Cline's public global plugin directory. */
export class ClinePluginInstaller {
  constructor(
    private readonly pluginDir: string,
    private readonly expectation: ClinePluginExpectation,
  ) {}
  pluginPath(): string {
    return join(this.pluginDir, CLINE_PLUGIN_FILENAME);
  }
  hookDir(): string {
    return join(dirname(this.pluginDir), 'hooks');
  }
  sessionShutdownHookPath(): string {
    return join(this.hookDir(), CLINE_SESSION_SHUTDOWN_HOOK_FILENAME);
  }
  installationIdPath(): string {
    return join(this.pluginDir, CLINE_INSTALLATION_ID_FILENAME);
  }
  private expected(): ClinePluginExpectation {
    return { ...this.expectation, installationIdPath: this.installationIdPath() };
  }
  pluginDefinition(): Readonly<{ path: string; content: string }> {
    return Object.freeze({ path: this.pluginPath(), content: clinePluginSource(this.expected()) });
  }
  sessionShutdownHookDefinition(): Readonly<{ path: string; content: string }> {
    return Object.freeze({
      path: this.sessionShutdownHookPath(),
      content: clineSessionShutdownHookSource(this.expected()),
    });
  }
  installationIdentityDefinition(): Readonly<{ path: string; content: string }> {
    return Object.freeze({ path: this.installationIdPath(), content: `${this.expected().installationId}\n` });
  }
  private applyDefinition(definition: Readonly<{ path: string; content: string }>, maxBytes: number): void {
    const current = optionalRegularFile(definition.path, maxBytes);
    if (current !== null && current !== definition.content) throw new ClinePluginInstallFailed(`refusing to overwrite non-Sapilume file: ${definition.path}`);
    createUtf8RegularFileIfMissingOrExact(definition.path, definition.content);
  }
  private queryDefinition(definition: Readonly<{ path: string; content: string }>, maxBytes: number): boolean {
    const current = optionalRegularFile(definition.path, maxBytes);
    if (current !== null && current !== definition.content) throw new ClinePluginInstallFailed(`file is not Sapilume-owned: ${definition.path}`);
    return current !== null;
  }
  private removeDefinition(definition: Readonly<{ path: string; content: string }>, maxBytes: number, intent?: NativeUnlinkIntent): void {
    const current = optionalRegularFile(definition.path, maxBytes);
    if (current !== null) removeUtf8RegularFileIfExact(definition.path, definition.content, intent);
  }
  applyPluginDefinition(): void {
    ensureNonSymlinkDirectory(this.pluginDir);
    this.applyDefinition(this.pluginDefinition(), 64 * 1024);
  }
  applySessionShutdownHook(): void {
    ensureNonSymlinkDirectory(this.hookDir());
    this.applyDefinition(this.sessionShutdownHookDefinition(), 64 * 1024);
  }
  applyInstallationIdentity(): void {
    ensureNonSymlinkDirectory(this.pluginDir);
    this.applyDefinition(this.installationIdentityDefinition(), 4 * 1024);
  }
  queryPluginDefinition(): boolean {
    return this.queryDefinition(this.pluginDefinition(), 64 * 1024);
  }
  querySessionShutdownHook(): boolean {
    return this.queryDefinition(this.sessionShutdownHookDefinition(), 64 * 1024);
  }
  queryInstallationIdentity(): boolean {
    return this.queryDefinition(this.installationIdentityDefinition(), 4 * 1024);
  }
  removePluginDefinition(intent?: NativeUnlinkIntent): void {
    this.removeDefinition(this.pluginDefinition(), 64 * 1024, intent);
  }
  removeSessionShutdownHook(intent?: NativeUnlinkIntent): void {
    this.removeDefinition(this.sessionShutdownHookDefinition(), 64 * 1024, intent);
  }
  removeInstallationIdentity(intent?: NativeUnlinkIntent): void {
    this.removeDefinition(this.installationIdentityDefinition(), 4 * 1024, intent);
  }
  async installOrRepair(): Promise<string> {
    try {
      const expected = this.expected();
      if (!isClinePluginExpectationAbsolute(expected)) throw new ClinePluginInstallFailed('plugin expectation requires absolute runtime paths');
      const definitions = [
        [this.pluginDefinition(), 64 * 1024] as const,
        [this.sessionShutdownHookDefinition(), 64 * 1024] as const,
        [this.installationIdentityDefinition(), 4 * 1024] as const,
      ];
      const existed = definitions.map(([definition, maxBytes]) => optionalRegularFile(definition.path, maxBytes) !== null);
      try {
        this.applyPluginDefinition();
        this.applySessionShutdownHook();
        this.applyInstallationIdentity();
        const observed = await new FileClinePluginProbe(this.pluginDir, expected, this.hookDir()).probeClinePlugin();
        if (!observed.configured || observed.definitionDigest === null || observed.error !== null)
          throw new ClinePluginInstallFailed(observed.error ?? 'written plugin entry could not be verified');
      } catch (error) {
        const rollbackFailures: unknown[] = [];
        for (let index = definitions.length - 1; index >= 0; index -= 1) {
          if (!existed[index]) {
            const [definition] = definitions[index]!;
            try {
              removeUtf8RegularFileIfExact(definition.path, definition.content);
            } catch (rollbackError) {
              if (process.platform === 'win32') rollbackFailures.push(rollbackError);
            }
          }
        }
        if (rollbackFailures.length > 0) {
          throw new ClinePluginInstallFailed('installation failed and created objects could not be rolled back', {
            cause: new AggregateError([error, ...rollbackFailures], 'Cline installation rollback failed'),
          });
        }
        throw error;
      }
      return expected.installationId;
    } catch (error) {
      if (error instanceof ClinePluginInstallFailed) throw error;
      throw new ClinePluginInstallFailed(error instanceof Error ? error.message : String(error), process.platform === 'win32' ? { cause: error } : undefined);
    }
  }
  uninstall(): void {
    try {
      this.queryPluginDefinition();
      this.querySessionShutdownHook();
      this.queryInstallationIdentity();
      this.removeInstallationIdentity();
      this.removeSessionShutdownHook();
      this.removePluginDefinition();
      if (this.residue().length > 0) throw new ClinePluginInstallFailed('uninstall left Sapilume-owned residue');
    } catch (error) {
      if (error instanceof ClinePluginInstallFailed) throw error;
      throw new ClinePluginInstallFailed(error instanceof Error ? error.message : String(error), process.platform === 'win32' ? { cause: error } : undefined);
    }
  }
  residue(): readonly string[] {
    const source = optionalRegularFile(this.pluginPath(), 64 * 1024);
    const shutdownHook = optionalRegularFile(this.sessionShutdownHookPath(), 64 * 1024);
    const identity = optionalRegularFile(this.installationIdPath(), 4 * 1024);
    if (source === null && shutdownHook === null && identity === null) return [];
    const expected = this.expected();
    if (source !== clinePluginSource(expected) || shutdownHook !== clineSessionShutdownHookSource(expected) || identity !== `${expected.installationId}\n`)
      throw new ClinePluginInstallFailed('plugin entry, SessionShutdown hook and installation identity are not the exact Sapilume-owned set');
    return [CLINE_PLUGIN_FILENAME, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME, CLINE_INSTALLATION_ID_FILENAME];
  }
}
