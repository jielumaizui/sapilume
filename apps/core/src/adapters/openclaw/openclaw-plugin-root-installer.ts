import { dirname, join } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import {
  isOpenClawPluginExpectationAbsolute,
  OPENCLAW_PLUGIN_ENTRY_FILENAME,
  OPENCLAW_PLUGIN_ID,
  OPENCLAW_PLUGIN_MANIFEST_FILENAME,
  OPENCLAW_PLUGIN_PACKAGE_FILENAME,
  type OpenClawPluginExpectation,
  openClawPluginEntrySource,
  openClawPluginManifestSource,
  openClawPluginPackageSource,
} from './openclaw-plugin-definition.js';

export class OpenClawPluginInstallFailed extends Error {
  readonly code = 'OPENCLAW_PLUGIN_INSTALL_FAILED';
  constructor(detail: string | Error) {
    super(
      `Sapilume OpenClaw plugin installation failed: ${detail instanceof Error ? detail.message : detail}`,
      detail instanceof Error ? { cause: detail } : undefined,
    );
  }
}

function optionalFile(path: string, maxBytes: number): string | null {
  try {
    return readUtf8RegularFileNoFollow(path, maxBytes).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export interface OpenClawPluginRootState {
  readonly schema: 'OPENCLAW_PLUGIN_ROOT_STATE_V1';
  readonly presentFiles: readonly string[];
}

/** Owns only Sapilume's linked OpenClaw plugin files and installation identity. */
export class OpenClawPluginRootInstaller {
  constructor(private readonly expectation: OpenClawPluginExpectation) {}

  pluginRoot(): string {
    return dirname(this.expectation.installationIdPath);
  }

  pluginRootDefinition(): Readonly<{
    objectRef: string;
    files: readonly Readonly<{ path: string; content: string }>[];
  }> {
    return Object.freeze({
      objectRef: this.pluginRoot(),
      files: Object.freeze(
        this.expectedFiles()
          .slice(0, 3)
          .map(([path, content]) => Object.freeze({ path, content })),
      ),
    });
  }

  capturePluginRootState(): OpenClawPluginRootState {
    const presentFiles = this.pluginRootDefinition().files.flatMap(({ path, content }) => {
      const current = optionalFile(path, 64 * 1024);
      if (current === null) return [];
      if (current !== content) throw new OpenClawPluginInstallFailed(`plugin file is not Sapilume-owned: ${path}`);
      return [path];
    });
    return Object.freeze({ schema: 'OPENCLAW_PLUGIN_ROOT_STATE_V1', presentFiles: Object.freeze(presentFiles) });
  }

  restorePluginRootState(value: unknown): void {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new OpenClawPluginInstallFailed('plugin root state is not bound to the owned file set');
    }
    const state = value as OpenClawPluginRootState;
    const files = this.pluginRootDefinition().files;
    if (
      Object.keys(state).sort().join(',') !== 'presentFiles,schema' ||
      state.schema !== 'OPENCLAW_PLUGIN_ROOT_STATE_V1' ||
      !Array.isArray(state.presentFiles) ||
      new Set(state.presentFiles).size !== state.presentFiles.length ||
      state.presentFiles.some((path) => !files.some((file) => file.path === path)) ||
      files.filter(({ path }) => state.presentFiles.includes(path)).some(({ path }, index) => state.presentFiles[index] !== path)
    )
      throw new OpenClawPluginInstallFailed('plugin root state is not bound to the owned file set');
    const current = this.capturePluginRootState();
    if (state.presentFiles.length > 0) ensureNonSymlinkDirectory(this.pluginRoot());
    for (const { path, content } of files) {
      if (state.presentFiles.includes(path)) createUtf8RegularFileIfMissingOrExact(path, content);
      else if (current.presentFiles.includes(path)) removeUtf8RegularFileIfExact(path, content);
    }
    if (JSON.stringify(this.capturePluginRootState().presentFiles) !== JSON.stringify(state.presentFiles)) {
      throw new OpenClawPluginInstallFailed('plugin root restoration did not reproduce its owned file state');
    }
  }

  registrationDefinition(): Readonly<{ objectRef: string; root: string }> {
    return Object.freeze({ objectRef: OPENCLAW_PLUGIN_ID, root: this.pluginRoot() });
  }

  installationIdentityDefinition(): Readonly<{ path: string; content: string }> {
    return Object.freeze({ path: this.expectation.installationIdPath, content: `${this.expectation.installationId}\n` });
  }

  private expectedFiles(): readonly [string, string][] {
    return [
      [join(this.pluginRoot(), OPENCLAW_PLUGIN_ENTRY_FILENAME), openClawPluginEntrySource(this.expectation)],
      [join(this.pluginRoot(), OPENCLAW_PLUGIN_PACKAGE_FILENAME), openClawPluginPackageSource()],
      [join(this.pluginRoot(), OPENCLAW_PLUGIN_MANIFEST_FILENAME), openClawPluginManifestSource()],
      [this.expectation.installationIdPath, `${this.expectation.installationId}\n`],
    ];
  }

  applyPluginRoot(): void {
    if (!isOpenClawPluginExpectationAbsolute(this.expectation)) throw new OpenClawPluginInstallFailed('plugin expectation requires absolute runtime paths');
    ensureNonSymlinkDirectory(this.pluginRoot());
    for (const { path, content } of this.pluginRootDefinition().files) {
      const current = optionalFile(path, 64 * 1024);
      if (current !== null && current !== content) throw new OpenClawPluginInstallFailed(`refusing to overwrite non-Sapilume plugin file: ${path}`);
      createUtf8RegularFileIfMissingOrExact(path, content);
    }
  }

  queryPluginRoot(): boolean {
    const definition = this.pluginRootDefinition();
    const current = definition.files.map(({ path }) => optionalFile(path, 64 * 1024));
    if (current.every((content) => content === null)) return false;
    for (let index = 0; index < definition.files.length; index += 1) {
      if (current[index] !== definition.files[index]!.content) throw new OpenClawPluginInstallFailed(`plugin root differs: ${definition.files[index]!.path}`);
    }
    return true;
  }

  applyInstallationIdentity(): void {
    ensureNonSymlinkDirectory(this.pluginRoot());
    const definition = this.installationIdentityDefinition();
    const current = optionalFile(definition.path, 4 * 1024);
    if (current !== null && current !== definition.content) throw new OpenClawPluginInstallFailed('installation identity belongs to another installation');
    createUtf8RegularFileIfMissingOrExact(definition.path, definition.content);
  }

  queryInstallationIdentity(): boolean {
    const definition = this.installationIdentityDefinition();
    const current = optionalFile(definition.path, 4 * 1024);
    if (current !== null && current !== definition.content) throw new OpenClawPluginInstallFailed('installation identity belongs to another installation');
    return current !== null;
  }

  removeInstallationIdentity(): void {
    const definition = this.installationIdentityDefinition();
    const current = optionalFile(definition.path, 4 * 1024);
    if (current !== null) removeUtf8RegularFileIfExact(definition.path, definition.content);
  }
}
