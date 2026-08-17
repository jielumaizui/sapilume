import { dirname, join } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, ensureNonSymlinkDirectory, readUtf8RegularFileNoFollow, removeUtf8RegularFileIfExact } from '@sapilume/agent-connector-bridge/safe-files';
import { CLINE_INSTALLATION_ID_FILENAME, CLINE_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/cline-connector-extension-contract';
import { clinePluginSource, clineSessionShutdownHookSource, isClinePluginExpectationAbsolute, type ClinePluginExpectation, CLINE_PLUGIN_FILENAME, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME } from './cline-plugin-definition.js';
import { FileClinePluginProbe } from './cline-plugin-probe.js';

export class ClinePluginInstallFailed extends Error {
  readonly code = 'CLINE_PLUGIN_INSTALL_FAILED';
  constructor(detail: string) { super(`Sapilume Cline plugin installation failed: ${detail}`); }
}

function optionalRegularFile(path: string, maxBytes: number): string | null {
  try { return readUtf8RegularFileNoFollow(path, maxBytes).content; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** Owns only Sapilume's exact entry and identity in Cline's public global plugin directory. */
export class ClinePluginInstaller {
  constructor(private readonly pluginDir: string, private readonly expectation: ClinePluginExpectation) {}
  pluginPath(): string { return join(this.pluginDir, CLINE_PLUGIN_FILENAME); }
  hookDir(): string { return join(dirname(this.pluginDir), 'hooks'); }
  sessionShutdownHookPath(): string { return join(this.hookDir(), CLINE_SESSION_SHUTDOWN_HOOK_FILENAME); }
  installationIdPath(): string { return join(this.pluginDir, CLINE_INSTALLATION_ID_FILENAME); }
  private expected(): ClinePluginExpectation { return { ...this.expectation, installationIdPath: this.installationIdPath() }; }
  async installOrRepair(): Promise<string> {
    try {
      const expected = this.expected();
      if (!isClinePluginExpectationAbsolute(expected)) throw new ClinePluginInstallFailed('plugin expectation requires absolute runtime paths');
      ensureNonSymlinkDirectory(this.pluginDir);
      ensureNonSymlinkDirectory(this.hookDir());
      const pluginPath = this.pluginPath();
      const shutdownHookPath = this.sessionShutdownHookPath();
      const identityPath = this.installationIdPath();
      const source = clinePluginSource(expected);
      const shutdownHook = clineSessionShutdownHookSource(expected);
      const existingPlugin = optionalRegularFile(pluginPath, 64 * 1024);
      const existingShutdownHook = optionalRegularFile(shutdownHookPath, 64 * 1024);
      const existingIdentity = optionalRegularFile(identityPath, 4 * 1024);
      if (existingPlugin !== null && existingPlugin !== source) throw new ClinePluginInstallFailed(`refusing to overwrite non-Sapilume plugin entry: ${pluginPath}`);
      if (existingShutdownHook !== null && existingShutdownHook !== shutdownHook) throw new ClinePluginInstallFailed(`refusing to overwrite non-Sapilume SessionShutdown hook: ${shutdownHookPath}`);
      if (existingIdentity !== null && !CLINE_INSTALLATION_ID_PATTERN.test(existingIdentity.trim())) throw new ClinePluginInstallFailed(`installation identity is not Sapilume-owned: ${identityPath}`);
      if (!(existingPlugin === null && existingShutdownHook === null && existingIdentity === null) && !(existingPlugin !== null && existingShutdownHook !== null && existingIdentity !== null)) throw new ClinePluginInstallFailed('plugin entry, SessionShutdown hook and installation identity must be created and removed together');
      if (existingIdentity !== null && existingIdentity.trim() !== expected.installationId) throw new ClinePluginInstallFailed(`installation identity differs from this Sapilume data directory: ${identityPath}`);
      const files: readonly [string, string][] = [
        [pluginPath, source],
        [shutdownHookPath, shutdownHook],
        [identityPath, `${expected.installationId}\n`],
      ];
      const createdNow: [string, string][] = [];
      try {
        for (const [path, content] of files) if (createUtf8RegularFileIfMissingOrExact(path, content)) createdNow.push([path, content]);
        const observed = await new FileClinePluginProbe(this.pluginDir, expected, this.hookDir()).probeClinePlugin();
        if (!observed.configured || observed.definitionDigest === null || observed.error !== null) throw new ClinePluginInstallFailed(observed.error ?? 'written plugin entry could not be verified');
      } catch (error) {
        for (const [path, content] of createdNow.reverse()) {
          try { removeUtf8RegularFileIfExact(path, content); } catch { /* Preserve a concurrent or tampered file for explicit repair. */ }
        }
        throw error;
      }
      return expected.installationId;
    } catch (error) { if (error instanceof ClinePluginInstallFailed) throw error; throw new ClinePluginInstallFailed(error instanceof Error ? error.message : String(error)); }
  }
  uninstall(): void {
    try {
      const expected = this.expected();
      const source = optionalRegularFile(this.pluginPath(), 64 * 1024);
      const shutdownHook = optionalRegularFile(this.sessionShutdownHookPath(), 64 * 1024);
      const identity = optionalRegularFile(this.installationIdPath(), 4 * 1024);
      if (source === null && shutdownHook === null && identity === null) return;
      if (source !== clinePluginSource(expected) || shutdownHook !== clineSessionShutdownHookSource(expected) || identity !== `${expected.installationId}\n`) throw new ClinePluginInstallFailed('plugin entry, SessionShutdown hook and installation identity are not the exact Sapilume-owned set');
      removeUtf8RegularFileIfExact(this.pluginPath(), source);
      removeUtf8RegularFileIfExact(this.sessionShutdownHookPath(), shutdownHook);
      removeUtf8RegularFileIfExact(this.installationIdPath(), identity);
      if (this.residue().length > 0) throw new ClinePluginInstallFailed('uninstall left Sapilume-owned residue');
    } catch (error) { if (error instanceof ClinePluginInstallFailed) throw error; throw new ClinePluginInstallFailed(error instanceof Error ? error.message : String(error)); }
  }
  residue(): readonly string[] {
    const source = optionalRegularFile(this.pluginPath(), 64 * 1024);
    const shutdownHook = optionalRegularFile(this.sessionShutdownHookPath(), 64 * 1024);
    const identity = optionalRegularFile(this.installationIdPath(), 4 * 1024);
    if (source === null && shutdownHook === null && identity === null) return [];
    const expected = this.expected();
    if (source !== clinePluginSource(expected) || shutdownHook !== clineSessionShutdownHookSource(expected) || identity !== `${expected.installationId}\n`) throw new ClinePluginInstallFailed('plugin entry, SessionShutdown hook and installation identity are not the exact Sapilume-owned set');
    return [CLINE_PLUGIN_FILENAME, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME, CLINE_INSTALLATION_ID_FILENAME];
  }
}
