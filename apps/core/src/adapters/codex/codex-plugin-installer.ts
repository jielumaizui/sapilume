import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  assertNonSymlinkDirectory,
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfMissingOrExact,
  replaceUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import { type NativeDirectoryIdentity, secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { z } from 'zod';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../../support/canonical-json.js';
import { type NativeFileDefinition, replaceNativeFileDefinition } from '../../support/native-definition-files.js';
import { cleanupAndRethrow, runAllCleanups } from '../../support/resource-cleanup.js';
import type { CodexCliRunner } from './codex-cli-process.js';
import { type CodexMarketplaceConfigurationRestorer, codexMarketplaceConfigurationSchema } from './codex-marketplace-configuration.js';
import { CodexNativeRetirement } from './codex-native-retirement.js';
import type { CodexPluginStatus } from './codex-observation.js';
import { CODEX_COMPATIBILITY_POLICY } from './codex-observation.js';
import { type CodexPlatformPolicy, createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CODEX_MARKETPLACE_NAME, CODEX_PLUGIN_ID, CODEX_PLUGIN_NAME } from './codex-plugin-identity.js';
import { CODEX_PLUGIN_FILES, FileCodexPluginProbe } from './codex-plugin-probe.js';
import { type CodexPluginLayout, readCodexPluginTemplate } from './codex-plugin-template.js';

export class CodexPluginInstallFailed extends Error {
  readonly code = 'CODEX_PLUGIN_INSTALL_FAILED';

  constructor(detail: string) {
    super(`Sapilume Codex plugin installation failed: ${detail}`);
    this.name = 'CodexPluginInstallFailed';
  }
}

/**
 * The official CLI records the marketplace source in the extended-length
 * (\\?\-prefixed) form on Windows; only realpathSync.native round-trips it —
 * the JS realpath mangles it into a bare drive letter.
 */
function canonicalPath(path: string): string {
  return realpathSync.native(path);
}

const RENDERING_SUFFIX = '.rendering';
const PREVIOUS_SUFFIX = '.previous';
const pluginStateSchema = z
  .object({
    schema: z.literal('CODEX_PLUGIN_STATE_V1'),
    state: z
      .object({
        configuration: z.object({ enabled: z.boolean().optional() }).strict().nullable(),
        cachePresent: z.boolean(),
        versions: z.array(z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/), manifest: z.string(), hooks: z.string(), mcp: z.string() }).strict()),
      })
      .strict(),
  })
  .strict();
const TEMPLATE_OUTPUTS = [
  ['marketplace.json', '.agents/plugins/marketplace.json'],
  ['plugin.json', 'plugins/sapilume/.codex-plugin/plugin.json'],
  ['mcp.json', 'plugins/sapilume/.mcp.json'],
  ['hooks.json', 'plugins/sapilume/hooks/hooks.json'],
] as const;

const TEMPLATE_DIRECTORIES = [
  ...new Set([
    '',
    ...TEMPLATE_OUTPUTS.flatMap(([, output]) => {
      const parts = output.split('/');
      return parts.slice(0, -1).map((_part, index) => parts.slice(0, index + 1).join('/'));
    }),
  ]),
];

const marketplaceStateSchema = z
  .object({
    schema: z.literal('CODEX_MARKETPLACE_STATE_V2'),
    configuration: codexMarketplaceConfigurationSchema.nullable(),
    artifacts: z.array(z.object({ directories: z.number().int().min(0), files: z.number().int().min(0) }).strict()).length(3),
  })
  .strict();
const invalidMarketplaceState = (detail: string): Error => new CodexPluginInstallFailed(detail);
const legacyMarketplaceState = (registered: boolean, artifacts: readonly { directories: number; files: number }[]): string =>
  `CODEX_MARKETPLACE_STATE_V1:${registered ? 1 : 0}:${artifacts.map(({ directories, files }) => `${directories},${files}`).join(':')}`;

export type CodexPluginConfigurationRestorer = (codexHome: string, value: { readonly enabled?: boolean } | null) => Promise<void>;

/** Exact render-owned paths of the current atomic publication protocol. */
export function marketplaceRenderArtifactPaths(targetDir: string): string[] {
  return [targetDir, `${targetDir}${RENDERING_SUFFIX}`, `${targetDir}${PREVIOUS_SUFFIX}`];
}

/**
 * Installs, repairs and removes the Sapilume Codex plugin strictly through
 * public Codex command surfaces.
 * It never edits Codex config files directly.
 */
export class CodexPluginInstaller {
  readonly agentType = CODEX_AGENT_TYPE;
  private readonly pluginVersion: string;

  constructor(
    private readonly layout: CodexPluginLayout,
    private readonly runner: CodexCliRunner,
    private readonly platformPolicy: CodexPlatformPolicy = createCodexPlatformPolicy(),
    private readonly restoreConfiguration?: CodexPluginConfigurationRestorer,
    private readonly restoreMarketplaceConfiguration?: CodexMarketplaceConfigurationRestorer,
  ) {
    this.pluginVersion = layout.pluginVersion ?? CODEX_COMPATIBILITY_POLICY.expectedPluginVersion;
  }

  marketplaceDefinition(targetDir: string): Readonly<{ objectRef: string; files: readonly Readonly<{ path: string; content: string }>[] }> {
    const files = TEMPLATE_OUTPUTS.map(([sourceRelative, outputRelative]) => {
      const content = readCodexPluginTemplate(sourceRelative, this.layout, this.platformPolicy);
      return Object.freeze({ path: join(targetDir, outputRelative), content });
    });
    return Object.freeze({ objectRef: targetDir, files: Object.freeze(files) });
  }

  pluginDefinition(): Readonly<{ objectRef: string; version: string }> {
    return Object.freeze({ objectRef: CODEX_PLUGIN_ID, version: this.pluginVersion });
  }

  /** Renders the marketplace template tree with absolute bridge paths. */
  renderMarketplace(targetDir: string): void {
    const stagingDir = `${targetDir}${RENDERING_SUFFIX}`;
    const previousDir = `${targetDir}${PREVIOUS_SUFFIX}`;
    this.recoverInterruptedRender(targetDir, stagingDir, previousDir);
    let stagingCreated = false;
    try {
      mkdirSync(stagingDir, { recursive: false });
      stagingCreated = true;
      for (const definition of this.marketplaceDefinition(stagingDir).files) {
        const output = definition.path;
        if (this.platformPolicy.verifyMarketplaceTreeOwnership) {
          ensureNonSymlinkDirectory(join(output, '..'));
          if (!createUtf8RegularFileIfMissingOrExact(output, definition.content)) throw new CodexPluginInstallFailed('staging file already exists');
        } else {
          mkdirSync(join(output, '..'), { recursive: true });
          writeFileSync(output, definition.content, { flag: 'wx', mode: 0o600 });
        }
      }
    } catch (error) {
      if (this.platformPolicy.verifyMarketplaceTreeOwnership && !stagingCreated) throw error;
      cleanupAndRethrow(error, 'marketplace render failed and its staging tree remained', [
        () => {
          this.removeRenderedMarketplace(stagingDir);
        },
      ]);
    }

    let previousMoved = false;
    try {
      if (existsSync(targetDir)) {
        this.publishRenderedMarketplace(targetDir, previousDir);
        previousMoved = true;
      }
      this.publishRenderedMarketplace(stagingDir, targetDir);
    } catch (error) {
      cleanupAndRethrow(error, 'marketplace publication failed and rollback was incomplete', [
        () => this.removeRenderedMarketplace(stagingDir),
        () => {
          if (previousMoved) {
            this.publishRenderedMarketplace(previousDir, targetDir);
          }
        },
      ]);
    }
    if (previousMoved) {
      this.removeRenderedMarketplace(previousDir);
    }
  }

  private publishRenderedMarketplace(source: string, destination: string): void {
    if (!this.platformPolicy.verifyMarketplaceTreeOwnership) {
      renameSync(source, destination);
      return;
    }
    const root = this.assertRenderedMarketplace(source, true).directories[0];
    if (root === undefined) throw new CodexPluginInstallFailed('marketplace publication source is absent');
    const parent = secureNativeFiles.describeDirectory(dirname(source), false);
    try {
      secureNativeFiles.publishWindowsDirectoryIfIdentity(source, destination, root.dev, root.ino, parent.dev, parent.ino);
    } catch (error) {
      cleanupAndRethrow(error, 'marketplace publication failed and its source could not be restored', [
        () => {
          let published: NativeDirectoryIdentity;
          try {
            published = secureNativeFiles.describeDirectory(destination, false);
          } catch (observationError) {
            if ((observationError as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw observationError;
          }
          if (published.dev !== root.dev || published.ino !== root.ino) throw new CodexPluginInstallFailed('publication destination identity changed');
          secureNativeFiles.publishWindowsDirectoryIfIdentity(destination, source, root.dev, root.ino, parent.dev, parent.ino);
        },
      ]);
    }
  }

  private assertRenderedMarketplace(
    targetDir: string,
    allowPartial = false,
  ): Readonly<{
    directories: readonly NativeDirectoryIdentity[];
    fileCount: number;
    fileMask: number;
  }> {
    const expected = new Map(this.marketplaceDefinition(targetDir).files.map(({ path, content }) => [path, content]));
    const verifyOwnership = this.platformPolicy.verifyMarketplaceTreeOwnership;
    const normalizedRoot = join(targetDir, '.');
    const directories = new Set<string>([normalizedRoot]);
    const identities: NativeDirectoryIdentity[] = [];
    if (verifyOwnership) {
      try {
        identities.push(secureNativeFiles.describeDirectory(targetDir, false));
      } catch (error) {
        if (allowPartial && (error as NodeJS.ErrnoException).code === 'ENOENT') return { directories: [], fileCount: 0, fileMask: 0 };
        throw error;
      }
      for (const path of TEMPLATE_DIRECTORIES) directories.add(join(targetDir, path));
    }
    const observed: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        const metadata = lstatSync(path);
        if (metadata.isSymbolicLink()) throw new CodexPluginInstallFailed(`marketplace render contains a link: ${path}`);
        if (metadata.isDirectory()) {
          if (verifyOwnership && !directories.has(path)) throw new CodexPluginInstallFailed(`marketplace render contains a foreign directory: ${path}`);
          if (verifyOwnership) identities.push(secureNativeFiles.describeDirectory(path, false));
          walk(path);
        } else if (metadata.isFile()) observed.push(path);
        else throw new CodexPluginInstallFailed(`marketplace render contains an unsupported object: ${path}`);
      }
    };
    walk(targetDir);
    if (!allowPartial && observed.length !== expected.size) throw new CodexPluginInstallFailed('marketplace render file denominator differs');
    for (const path of observed) {
      const content = expected.get(path);
      if (
        content === undefined ||
        (verifyOwnership ? readUtf8RegularFileNoFollow(path, Math.max(1, Buffer.byteLength(content))).content : readFileSync(path, 'utf8')) !== content
      ) {
        throw new CodexPluginInstallFailed(`marketplace render differs: ${relative(targetDir, path).split(sep).join('/')}`);
      }
    }
    const fileMask = [...expected.keys()].reduce((mask, path, index) => mask | (observed.includes(path) ? 1 << index : 0), 0);
    return { directories: identities, fileCount: observed.length, fileMask };
  }

  private removeRenderedMarketplace(targetDir: string, retainRoot = false): void {
    if (!this.platformPolicy.verifyMarketplaceTreeOwnership) {
      rmSync(targetDir, { recursive: true, force: true });
      return;
    }
    const root = resolve(targetDir);
    const { directories } = this.assertRenderedMarketplace(root, true);
    if (directories.length === 0) return;
    const parent = secureNativeFiles.describeDirectory(dirname(root), false);
    const byPath = new Map(directories.map((directory) => [directory.path, directory]));
    runAllCleanups('marketplace render cleanup failed', [
      ...this.marketplaceDefinition(root).files.map(({ path, content }) => () => {
        const expectedParent = byPath.get(dirname(path));
        if (expectedParent !== undefined) removeUtf8RegularFileIfMissingOrExact(path, content, expectedParent);
      }),
      ...[...directories]
        .reverse()
        .filter((directory) => !retainRoot || directory !== directories[0])
        .map((directory) => () => {
          const expectedParent = directory === directories[0] ? parent : byPath.get(dirname(directory.path));
          if (expectedParent === undefined) throw new CodexPluginInstallFailed('render directory parent identity is absent');
          secureNativeFiles.removeWindowsDirectoryIfIdentity(directory.path, directory.dev, directory.ino, expectedParent.dev, expectedParent.ino);
        }),
    ]);
  }

  /** Refresh only cache bytes proven equal to the receipt-authenticated marketplace definition. */
  async refreshMarketplaceDefinition(codexHome: string, marketplaceDir: string, previous: unknown): Promise<void> {
    const next = this.marketplaceDefinition(marketplaceDir);
    const before = previous as NativeFileDefinition;
    if (typeof before !== 'object' || before === null || !('files' in before) || !Array.isArray(before.files) || before.objectRef !== marketplaceDir)
      throw new CodexPluginInstallFailed('marketplace refresh definition differs');
    const cacheRoot = join(codexHome, 'plugins', 'cache', CODEX_MARKETPLACE_NAME, CODEX_PLUGIN_NAME);
    const changes: Array<{ path: string; before: string; after: string }> = [];
    if (existsSync(cacheRoot)) {
      assertNonSymlinkDirectory(cacheRoot);
      const versions = readdirSync(cacheRoot, { withFileTypes: true });
      if (versions.length > 64) throw new CodexPluginInstallFailed('plugin cache version denominator exceeds its bound');
      for (const version of versions) {
        if (!version.isDirectory() || version.isSymbolicLink() || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(version.name))
          throw new CodexPluginInstallFailed('plugin cache version is not an owned directory');
        for (const { path: relativePath } of Object.values(CODEX_PLUGIN_FILES)) {
          const sourcePath = join(marketplaceDir, 'plugins', 'sapilume', relativePath);
          const oldSource = before.files.find((file) => file.path === sourcePath);
          const newSource = next.files.find((file) => file.path === sourcePath);
          if (oldSource === undefined || newSource === undefined) throw new CodexPluginInstallFailed('marketplace refresh file denominator differs');
          const path = join(cacheRoot, version.name, relativePath);
          const current = readUtf8RegularFileNoFollow(path, 256 * 1024).content;
          const oldValue = JSON.parse(oldSource.content) as Record<string, unknown>;
          const newValue = JSON.parse(newSource.content) as Record<string, unknown>;
          if (relativePath === CODEX_PLUGIN_FILES.manifest.path) {
            oldValue['version'] = version.name;
            newValue['version'] = version.name;
          }
          const currentValue = JSON.parse(current) as unknown;
          if (!isDeepStrictEqual(currentValue, oldValue) && !isDeepStrictEqual(currentValue, newValue))
            throw new CodexPluginInstallFailed('plugin cache changed outside this refresh');
          changes.push({ path, before: current, after: JSON.stringify(newValue) });
        }
      }
    }
    // Native registration/configuration is retained. Both sets are fixed by the same recorded definition.
    replaceNativeFileDefinition(previous, next);
    for (const change of changes) {
      if (change.before !== change.after) replaceUtf8RegularFileIfExact(change.path, change.before, change.after);
    }
    if (!(await this.queryMarketplace(codexHome, marketplaceDir))) throw new CodexPluginInstallFailed('marketplace did not attest after refresh');
  }

  async applyMarketplace(codexHome: string, marketplaceDir: string): Promise<void> {
    let before: CodexPluginStatus | null = null;
    if (this.platformPolicy.verifyMarketplaceTreeOwnership) {
      before = await this.pluginProbe(codexHome).probeCodexPlugin();
      if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
      if (before.marketplaceRegistered && (before.marketplaceSource === null || canonicalPath(before.marketplaceSource) !== canonicalPath(marketplaceDir))) {
        throw new CodexPluginInstallFailed('refusing to replace a marketplace registered from another root');
      }
    }
    mkdirSync(codexHome, { recursive: true });
    this.renderMarketplace(marketplaceDir);
    before ??= await this.pluginProbe(codexHome).probeCodexPlugin();
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.marketplaceRegistered) {
      if (this.platformPolicy.verifyMarketplaceTreeOwnership) return;
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    await this.runner.run(['plugin', 'marketplace', 'add', marketplaceDir], codexHome);
  }

  async applyPlugin(codexHome: string): Promise<void> {
    const before = await this.pluginProbe(codexHome).probeCodexPlugin();
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.pluginRegistered && !this.platformPolicy.inspectCompletePluginCache) {
      await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
    }
    await this.runner.run(['plugin', 'add', CODEX_PLUGIN_ID], codexHome);
  }

  async capturePluginState(codexHome: string): Promise<string> {
    return canonicalJsonScj1(
      { schema: 'CODEX_PLUGIN_STATE_V1', state: this.pluginProbe(codexHome).capturePluginState() },
      (detail) => new CodexPluginInstallFailed(detail),
    );
  }

  async restorePluginState(codexHome: string, beforeState: string): Promise<void> {
    if (!this.platformPolicy.inspectCompletePluginCache) throw new CodexPluginInstallFailed('plugin state restoration requires Windows ownership policy');
    const before = pluginStateSchema.parse(
      parseCanonicalJsonScj1(beforeState, (detail) => new CodexPluginInstallFailed(detail), { maximumBytes: 256 * 1024 }),
    ).state;
    const versions = new Map(before.versions.map((version) => [version.version, version]));
    if (versions.size !== before.versions.length || (!before.cachePresent && versions.size !== 0))
      throw new CodexPluginInstallFailed('plugin prestate cache is inconsistent');
    const fields = Object.keys(CODEX_PLUGIN_FILES) as Array<keyof typeof CODEX_PLUGIN_FILES>;
    for (const version of before.versions) {
      for (const field of fields) {
        const { template } = CODEX_PLUGIN_FILES[field];
        const expected = readCodexPluginTemplate(template, { ...this.layout, pluginVersion: version.version }, this.platformPolicy);
        if (!isDeepStrictEqual(JSON.parse(version[field]), JSON.parse(expected))) throw new CodexPluginInstallFailed('plugin prestate contains foreign bytes');
      }
    }
    const current = this.pluginProbe(codexHome).capturePluginState(true);
    if (isDeepStrictEqual(current, before)) return;
    if (current.versions.some(({ version }) => !versions.has(version) && version !== this.pluginVersion))
      throw new CodexPluginInstallFailed('plugin cache version changed outside this operation');
    const restoreConfiguration = !isDeepStrictEqual(current.configuration, before.configuration);
    if (restoreConfiguration && this.restoreConfiguration === undefined)
      throw new CodexPluginInstallFailed('public plugin configuration restoration is unavailable');
    const cacheRoot = join(codexHome, 'plugins', 'cache', CODEX_MARKETPLACE_NAME, CODEX_PLUGIN_NAME);
    const removeDirectory = (path: string): void => {
      try {
        lstatSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      const directory = secureNativeFiles.describeDirectory(path, false);
      const parent = secureNativeFiles.describeDirectory(dirname(path), false);
      secureNativeFiles.removeWindowsDirectoryIfIdentity(path, directory.dev, directory.ino, parent.dev, parent.ino);
    };
    for (const version of current.versions) {
      const saved = versions.get(version.version);
      const root = join(cacheRoot, version.version);
      for (const field of fields) {
        const content = version[field];
        if (content === null || content === saved?.[field]) continue;
        const path = join(root, CODEX_PLUGIN_FILES[field].path);
        removeUtf8RegularFileIfMissingOrExact(path, content, secureNativeFiles.describeDirectory(dirname(path), false));
      }
      if (saved === undefined) {
        removeDirectory(join(root, 'hooks'));
        removeDirectory(join(root, '.codex-plugin'));
        removeDirectory(root);
      }
    }
    if (before.cachePresent) {
      ensureNonSymlinkDirectory(cacheRoot);
      for (const version of before.versions) {
        for (const field of fields) {
          const path = join(cacheRoot, version.version, CODEX_PLUGIN_FILES[field].path);
          ensureNonSymlinkDirectory(dirname(path));
          createUtf8RegularFileIfMissingOrExact(path, version[field]);
        }
      }
    } else {
      removeDirectory(cacheRoot);
    }
    if (restoreConfiguration) {
      const configuration = before.configuration === null ? null : before.configuration.enabled === undefined ? {} : { enabled: before.configuration.enabled };
      await this.restoreConfiguration!(codexHome, configuration);
    }
    if ((await this.capturePluginState(codexHome)) !== beforeState) throw new CodexPluginInstallFailed('plugin prestate was not restored');
  }

  async queryMarketplace(codexHome: string, marketplaceDir: string): Promise<boolean> {
    if (this.platformPolicy.verifyMarketplaceTreeOwnership) {
      return (await this.queryMarketplaceCleanupState(codexHome, marketplaceDir)) === 'EXACT';
    }
    const observed = await this.pluginProbe(codexHome).probeCodexPlugin();
    if (observed.error !== null) throw new CodexPluginInstallFailed(observed.error);
    if (!existsSync(marketplaceDir)) {
      if (observed.marketplaceRegistered) throw new CodexPluginInstallFailed('registered marketplace render is absent');
      return false;
    }
    this.assertRenderedMarketplace(marketplaceDir);
    if (!observed.marketplaceRegistered) return false;
    if (observed.marketplaceSource === null || canonicalPath(observed.marketplaceSource) !== canonicalPath(marketplaceDir)) {
      throw new CodexPluginInstallFailed('registered marketplace points to another root');
    }
    return true;
  }

  async queryMarketplaceCleanupState(codexHome: string, marketplaceDir: string): Promise<'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT'> {
    if (!this.platformPolicy.verifyMarketplaceTreeOwnership) {
      throw new CodexPluginInstallFailed('marketplace cleanup classification requires Windows ownership policy');
    }
    const observed = await this.pluginProbe(codexHome).probeCodexPlugin();
    if (observed.error !== null) throw new CodexPluginInstallFailed(observed.error);
    const [target, staging, previous] = marketplaceRenderArtifactPaths(marketplaceDir).map((path) => this.assertRenderedMarketplace(path, true));
    if (target === undefined || staging === undefined || previous === undefined)
      throw new CodexPluginInstallFailed('marketplace artifact denominator is invalid');
    if (
      observed.marketplaceRegistered &&
      (observed.marketplaceSource === null || canonicalPath(observed.marketplaceSource) !== canonicalPath(marketplaceDir))
    ) {
      throw new CodexPluginInstallFailed('registered marketplace points to another root');
    }
    if (!observed.marketplaceRegistered && [target, staging, previous].every(({ directories }) => directories.length === 0)) return 'ABSENT';
    return observed.marketplaceRegistered &&
      target.fileCount === TEMPLATE_OUTPUTS.length &&
      staging.directories.length === 0 &&
      previous.directories.length === 0
      ? 'EXACT'
      : 'PARTIAL_CONFLICT';
  }

  async captureMarketplaceState(codexHome: string, marketplaceDir: string): Promise<string> {
    if (!this.platformPolicy.verifyMarketplaceTreeOwnership) throw new CodexPluginInstallFailed('marketplace prestate requires Windows ownership policy');
    const { status: observed, configuration } = this.pluginProbe(codexHome).captureMarketplaceState();
    if (
      observed.marketplaceRegistered &&
      (observed.marketplaceSource === null || canonicalPath(observed.marketplaceSource) !== canonicalPath(marketplaceDir))
    ) {
      throw new CodexPluginInstallFailed('registered marketplace points to another root');
    }
    const artifacts = marketplaceRenderArtifactPaths(marketplaceDir).map((root) => {
      const state = this.assertRenderedMarketplace(root, true);
      const directories = new Set(state.directories.map(({ path }) => path));
      const directoryMask = TEMPLATE_DIRECTORIES.reduce((mask, path, index) => mask | (directories.has(join(root, path)) ? 1 << index : 0), 0);
      return { directories: directoryMask, files: state.fileMask };
    });
    return canonicalJsonScj1({ schema: 'CODEX_MARKETPLACE_STATE_V2', configuration, artifacts }, invalidMarketplaceState);
  }

  async restoreMarketplaceState(codexHome: string, marketplaceDir: string, beforeState: string): Promise<void> {
    // V1 receipts lack authored registration fields. Read them without inventing the missing prestate.
    const modern = beforeState.startsWith('{')
      ? marketplaceStateSchema.parse(parseCanonicalJsonScj1(beforeState, invalidMarketplaceState, { maximumBytes: 6 * 1024 * 1024 + 4096 }))
      : null;
    const match = /^CODEX_MARKETPLACE_STATE_V1:([01]):([0-9]{1,3}),([0-9]{1,2}):([0-9]{1,3}),([0-9]{1,2}):([0-9]{1,3}),([0-9]{1,2})$/u.exec(beforeState);
    if (modern === null && match === null) throw new CodexPluginInstallFailed('invalid marketplace prestate');
    const registered = modern === null ? match![1] === '1' : modern.configuration !== null;
    const artifacts =
      modern?.artifacts ?? Array.from({ length: 3 }, (_, index) => ({ directories: Number(match![2 + index * 2]), files: Number(match![3 + index * 2]) }));
    for (const artifact of artifacts) {
      if (artifact.directories >= 1 << TEMPLATE_DIRECTORIES.length || artifact.files >= 1 << TEMPLATE_OUTPUTS.length)
        throw new CodexPluginInstallFailed('invalid marketplace prestate mask');
      const present = (path: string): boolean => (artifact.directories & (1 << TEMPLATE_DIRECTORIES.indexOf(path))) !== 0;
      for (const [index, path] of TEMPLATE_DIRECTORIES.entries()) {
        if (index !== 0 && (artifact.directories & (1 << index)) !== 0 && !present(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')) {
          throw new CodexPluginInstallFailed('marketplace prestate directory parent is absent');
        }
      }
      for (const [index, [, path]] of TEMPLATE_OUTPUTS.entries()) {
        if ((artifact.files & (1 << index)) !== 0 && !present(path.slice(0, path.lastIndexOf('/'))))
          throw new CodexPluginInstallFailed('marketplace prestate file parent is absent');
      }
    }
    if (
      (modern === null ? legacyMarketplaceState(registered, artifacts) : canonicalJsonScj1(modern, invalidMarketplaceState)) !== beforeState ||
      (registered && (artifacts[0]!.directories & 1) === 0)
    )
      throw new CodexPluginInstallFailed('noncanonical marketplace prestate');
    const currentText = await this.captureMarketplaceState(codexHome, marketplaceDir);
    const current = marketplaceStateSchema.parse(JSON.parse(currentText));
    const currentlyRegistered = current.configuration !== null;
    if ((modern === null ? legacyMarketplaceState(currentlyRegistered, current.artifacts) : currentText) === beforeState) return;
    const restoreRegistration = registered && !currentlyRegistered;
    if (restoreRegistration && modern === null) throw new CodexPluginInstallFailed('original marketplace registration is absent');
    if (restoreRegistration && this.restoreMarketplaceConfiguration === undefined)
      throw new CodexPluginInstallFailed('public marketplace configuration restoration is unavailable');
    if (modern !== null && registered && currentlyRegistered && !isDeepStrictEqual(modern.configuration, current.configuration))
      throw new CodexPluginInstallFailed('marketplace configuration changed outside this restoration');
    if (modern?.configuration != null && !isAbsolute(modern.configuration.source ?? ''))
      throw new CodexPluginInstallFailed('marketplace prestate source is not absolute');
    if (
      modern?.configuration?.source !== undefined &&
      existsSync(modern.configuration.source) &&
      canonicalPath(modern.configuration.source) !== canonicalPath(marketplaceDir)
    )
      throw new CodexPluginInstallFailed('marketplace prestate points to another root');
    const removedAll = !registered && currentlyRegistered;
    const restoreArtifacts = artifacts.map((artifact, index) => removedAll || !isDeepStrictEqual(artifact, current.artifacts[index]));
    if (removedAll) await this.removeMarketplace(codexHome, marketplaceDir);
    else {
      for (const [index, root] of marketplaceRenderArtifactPaths(marketplaceDir).entries()) {
        if (restoreArtifacts[index]) this.removeRenderedMarketplace(root, registered && index === 0);
      }
    }
    for (const [index, root] of marketplaceRenderArtifactPaths(marketplaceDir).entries()) {
      if (!restoreArtifacts[index]) continue;
      const artifact = artifacts[index]!;
      for (const [directoryIndex, path] of TEMPLATE_DIRECTORIES.entries()) {
        if ((artifact.directories & (1 << directoryIndex)) !== 0) ensureNonSymlinkDirectory(join(root, path));
      }
      for (const [fileIndex, file] of this.marketplaceDefinition(root).files.entries()) {
        if ((artifact.files & (1 << fileIndex)) !== 0) createUtf8RegularFileIfMissingOrExact(file.path, file.content);
      }
    }
    if (restoreRegistration) {
      if (canonicalPath(modern!.configuration!.source!) !== canonicalPath(marketplaceDir))
        throw new CodexPluginInstallFailed('marketplace prestate points to another root');
      await this.restoreMarketplaceConfiguration!(codexHome, modern!.configuration!);
    }
    const restoredText = await this.captureMarketplaceState(codexHome, marketplaceDir);
    const restored = marketplaceStateSchema.parse(JSON.parse(restoredText));
    if ((modern === null ? legacyMarketplaceState(restored.configuration !== null, restored.artifacts) : restoredText) !== beforeState)
      throw new CodexPluginInstallFailed('marketplace prestate was not restored');
  }

  async queryPlugin(codexHome: string): Promise<boolean> {
    return this.pluginCleanupState(await this.pluginProbe(codexHome).probeCodexPlugin()) === 'EXACT';
  }

  async queryPluginCleanupState(codexHome: string): Promise<'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT'> {
    if (!this.platformPolicy.inspectCompletePluginCache) throw new CodexPluginInstallFailed('plugin cleanup classification requires Windows ownership policy');
    return this.pluginCleanupState(await this.pluginProbe(codexHome).probeCodexPlugin());
  }

  private pluginCleanupState(observed: CodexPluginStatus): 'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT' {
    if (observed.error !== null) throw new CodexPluginInstallFailed(observed.error);
    const configured =
      observed.pluginRegistered &&
      observed.pluginInstalled &&
      observed.pluginEnabled &&
      observed.installedVersion === this.pluginVersion &&
      observed.mcpServerConfigured &&
      observed.definitionDigest !== null;
    if (configured) return 'EXACT';
    if (!observed.pluginRegistered && !observed.cachePresent && !observed.pluginInstalled) return 'ABSENT';
    if (this.platformPolicy.inspectCompletePluginCache && observed.installedVersion === null && (observed.pluginRegistered || observed.cachePresent))
      return 'PARTIAL_CONFLICT';
    if (
      this.platformPolicy.inspectCompletePluginCache &&
      observed.cachePresent &&
      observed.installedVersion !== null &&
      observed.mcpServerConfigured &&
      observed.definitionDigest !== null
    )
      return 'PARTIAL_CONFLICT';
    throw new CodexPluginInstallFailed('registered plugin differs from the expected Sapilume definition');
  }

  async removePlugin(codexHome: string, onRemovalSettled?: () => void): Promise<void> {
    const before = await this.pluginProbe(codexHome).probeCodexPlugin();
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (this.platformPolicy.inspectCompletePluginCache ? this.pluginCleanupState(before) !== 'ABSENT' : before.pluginRegistered) {
      await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
    }
    onRemovalSettled?.();
  }

  pluginResetRegistration(codexHome: string) {
    const retirement = new CodexNativeRetirement(this.runner, codexHome, 'plugin', CODEX_PLUGIN_ID);
    return {
      kind: 'codex' as const,
      capture: async () => {
        const state = this.pluginCleanupState(await this.pluginProbe(codexHome).probeCodexPlugin());
        if (state === 'ABSENT' || !(await retirement.supported())) return undefined;
        if (state !== 'EXACT') throw new CodexPluginInstallFailed('native plugin ownership is incomplete for reset');
        const instance = await retirement.instance();
        if (instance === null || !(await this.queryPlugin(codexHome)) || (await retirement.instance()) !== instance) {
          throw new CodexPluginInstallFailed('native plugin registration changed while planning reset');
        }
        return instance;
      },
      retire: (instance: string, key: string) => retirement.retire(instance, key),
    };
  }

  marketplaceResetRegistration(codexHome: string, marketplaceDir: string) {
    const retirement = new CodexNativeRetirement(this.runner, codexHome, 'marketplace', CODEX_MARKETPLACE_NAME);
    return {
      kind: 'codex' as const,
      capture: async () => {
        if (!(await this.queryMarketplace(codexHome, marketplaceDir)) || !(await retirement.supported())) return undefined;
        const instance = await retirement.instance();
        if (instance === null || !(await this.queryMarketplace(codexHome, marketplaceDir)) || (await retirement.instance()) !== instance) {
          throw new CodexPluginInstallFailed('native marketplace registration changed while planning reset');
        }
        return instance;
      },
      retire: async (instance: string, key: string) => {
        await retirement.retire(instance, key);
        this.removeMarketplaceRenders(marketplaceDir);
      },
    };
  }

  async removeMarketplace(codexHome: string, marketplaceDir: string, onRemovalSettled?: () => void): Promise<void> {
    const before = await this.pluginProbe(codexHome).probeCodexPlugin();
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (this.platformPolicy.verifyMarketplaceTreeOwnership) {
      for (const path of marketplaceRenderArtifactPaths(marketplaceDir)) this.assertRenderedMarketplace(path, true);
    } else {
      if (!existsSync(marketplaceDir)) {
        if (before.marketplaceRegistered) throw new CodexPluginInstallFailed('registered marketplace render is absent');
        return;
      }
      this.assertRenderedMarketplace(marketplaceDir);
    }
    if (before.marketplaceRegistered) {
      if (before.marketplaceSource === null || canonicalPath(before.marketplaceSource) !== canonicalPath(marketplaceDir)) {
        throw new CodexPluginInstallFailed('refusing to remove a marketplace registered from another root');
      }
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    this.removeMarketplaceRenders(marketplaceDir);
    // The CLI runner and the local render cleanup have both finished here.
    onRemovalSettled?.();
  }

  private removeMarketplaceRenders(marketplaceDir: string): void {
    for (const artifact of marketplaceRenderArtifactPaths(marketplaceDir)) this.removeRenderedMarketplace(artifact);
  }

  async removeRetiredMarketplace(codexHome: string, marketplaceDir: string): Promise<void> {
    const before = await this.pluginProbe(codexHome).probeCodexPlugin();
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.marketplaceRegistered) {
      if (before.marketplaceSource !== marketplaceDir) {
        throw new CodexPluginInstallFailed('refusing to remove a retired marketplace registered from another root');
      }
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
  }

  private pluginProbe(codexHome: string): FileCodexPluginProbe {
    return new FileCodexPluginProbe(
      codexHome,
      {
        nodePath: this.layout.nodePath,
        bridgeMainPath: this.layout.bridgeMainPath,
        templatesDir: this.layout.templatesDir,
      },
      this.platformPolicy,
    );
  }

  private recoverInterruptedRender(targetDir: string, stagingDir: string, previousDir: string): void {
    if (this.platformPolicy.verifyMarketplaceTreeOwnership) {
      for (const path of marketplaceRenderArtifactPaths(targetDir)) this.assertRenderedMarketplace(path, true);
    }
    // Crash between target -> previous and staging -> target: restore the
    // last published tree first, then discard the incomplete staging tree.
    if (!existsSync(targetDir) && existsSync(previousDir)) {
      this.publishRenderedMarketplace(previousDir, targetDir);
    }
    this.removeRenderedMarketplace(stagingDir);
    // Crash after staging -> target but before cleanup: the new target is the
    // published tree, so only the retired predecessor remains.
    if (existsSync(targetDir)) {
      this.removeRenderedMarketplace(previousDir);
    }
  }

  /** Installs the rendered marketplace and plugin through the selected platform's ownership rules. */
  async install(codexHome: string, marketplaceDir: string): Promise<CodexPluginStatus> {
    if (this.platformPolicy.verifyMarketplaceTreeOwnership) {
      await this.applyMarketplace(codexHome, marketplaceDir);
      await this.applyPlugin(codexHome);
    } else {
      mkdirSync(codexHome, { recursive: true });
      this.renderMarketplace(marketplaceDir);
      const before = await this.pluginProbe(codexHome).probeCodexPlugin();
      if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
      if (before.pluginRegistered) await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
      if (before.marketplaceRegistered) {
        await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
      }
      await this.runner.run(['plugin', 'marketplace', 'add', marketplaceDir], codexHome);
      await this.runner.run(['plugin', 'add', CODEX_PLUGIN_ID], codexHome);
    }
    const after = await this.pluginProbe(codexHome).probeCodexPlugin();
    this.assertInstalled(after, marketplaceDir);
    return after;
  }

  async uninstall(codexHome: string): Promise<void> {
    const before = await this.pluginProbe(codexHome).probeCodexPlugin();
    if (before.error !== null) {
      throw new CodexPluginInstallFailed(`cannot prove the pre-uninstall plugin state: ${before.error}`);
    }
    if (this.platformPolicy.inspectCompletePluginCache ? this.pluginCleanupState(before) !== 'ABSENT' : before.pluginRegistered) {
      await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
    }
    if (before.marketplaceRegistered) {
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    const after = await this.pluginProbe(codexHome).probeCodexPlugin();
    if (after.error !== null) {
      throw new CodexPluginInstallFailed(`cannot verify plugin removal: ${after.error}`);
    }
    if (after.pluginRegistered || after.cachePresent || after.pluginInstalled || after.marketplaceRegistered) {
      throw new CodexPluginInstallFailed('plugin registration, cache or marketplace still present after uninstall');
    }
  }

  private assertInstalled(status: CodexPluginStatus, marketplaceDir: string): void {
    if (status.error !== null) {
      throw new CodexPluginInstallFailed(status.error);
    }
    if (!status.marketplaceRegistered) {
      throw new CodexPluginInstallFailed('marketplace is not registered after install');
    }
    if (status.marketplaceSource === null) {
      throw new CodexPluginInstallFailed('marketplace source is missing after install');
    }
    let observedMarketplace: string;
    let expectedMarketplace: string;
    try {
      observedMarketplace = canonicalPath(status.marketplaceSource);
      expectedMarketplace = canonicalPath(marketplaceDir);
    } catch (error) {
      throw new CodexPluginInstallFailed(`cannot resolve the registered marketplace source: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (observedMarketplace !== expectedMarketplace) {
      throw new CodexPluginInstallFailed(`marketplace source mismatch: expected ${expectedMarketplace}, got ${observedMarketplace}`);
    }
    if (!status.pluginInstalled) {
      throw new CodexPluginInstallFailed('plugin is not installed after install');
    }
    if (!status.pluginEnabled) {
      throw new CodexPluginInstallFailed('plugin is installed but disabled');
    }
    if (status.installedVersion !== this.pluginVersion) {
      throw new CodexPluginInstallFailed(`expected version ${this.pluginVersion}, got ${status.installedVersion ?? 'none'}`);
    }
    if (!status.mcpServerConfigured) {
      throw new CodexPluginInstallFailed('MCP server is not configured after install');
    }
    if (status.definitionDigest === null) {
      throw new CodexPluginInstallFailed('plugin manifest, Hook or MCP definition is invalid');
    }
  }
}
