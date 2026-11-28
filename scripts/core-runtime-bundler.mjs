import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

/** One bundling/native-binding owner for executable generations and their measurement consumer. */
export function createCoreRuntimeBundler({ repoRoot, betterSqliteRoot, platform, defaultSecureFilesRoot, build }) {
  const secureFilesModules = new Set([
    join(repoRoot, 'packages', 'agent-connector-bridge', 'src', 'secure-native-files.ts'),
    join(repoRoot, 'packages', 'agent-connector-bridge', 'dist', 'secure-native-files.js'),
  ]);
  const builtin = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

  function sqlitePlugins(assetRelative) {
    const sqliteVectorAsset = `${assetRelative}/vec0${platform === 'win32' ? '.dll' : '.dylib'}`;
    return [
      {
        name: 'sapilume-better-sqlite3-native-owner',
        setup(buildApi) {
          buildApi.onResolve({ filter: /^better-sqlite3$/ }, () => ({
            path: 'better-sqlite3',
            namespace: 'sapilume-native',
          }));
          buildApi.onLoad({ filter: /^better-sqlite3$/, namespace: 'sapilume-native' }, () => ({
            loader: 'js',
            resolveDir: betterSqliteRoot,
            contents: `
              import createDatabase from './lib/database.js';
              import { createRequire } from 'node:module';
              import { fileURLToPath } from 'node:url';
              const addon = createRequire(import.meta.url)(fileURLToPath(new URL(${JSON.stringify(`${assetRelative}/better_sqlite3.node`)}, import.meta.url)));
              const Database = createDatabase(() => addon, true);
              export default Database;
            `,
          }));
        },
      },
      {
        name: 'sapilume-sqlite-vec-native-owner',
        setup(buildApi) {
          buildApi.onResolve({ filter: /^sqlite-vec$/ }, () => ({ path: 'sqlite-vec', namespace: 'sapilume-native' }));
          buildApi.onLoad({ filter: /^sqlite-vec$/, namespace: 'sapilume-native' }, () => ({
            loader: 'js',
            contents: `
              import { fileURLToPath } from 'node:url';
              const extensionPath = fileURLToPath(new URL(${JSON.stringify(sqliteVectorAsset)}, import.meta.url));
              export const load = (database) => database.loadExtension(extensionPath);
            `,
          }));
        },
      },
    ];
  }

  function validateMetafile(result, label) {
    for (const output of Object.values(result.metafile.outputs)) {
      for (const imported of output.imports) {
        if (imported.external && !builtin.has(imported.path)) {
          throw new Error(`DEVELOPMENT_EXECUTABLE_EXTERNAL_IMPORT: ${label}: ${imported.path}`);
        }
      }
    }
  }

  function secureFilesPlugin(outfile, assetRoot) {
    const bindingRelative = relative(dirname(outfile), join(assetRoot, 'build', 'Release', 'secure_files.node'))
      .split(sep)
      .join('/');
    return {
      name: 'sapilume-secure-files-native-owner',
      setup(buildApi) {
        buildApi.onLoad({ filter: /[/\\]secure-native-files\.(?:ts|js)$/ }, (args) => {
          if (!secureFilesModules.has(resolve(args.path))) return undefined;
          const source = readFileSync(args.path, 'utf8');
          const binding = "require('../build/Release/secure_files.node')";
          const parts = source.split(binding);
          if (parts.length !== 2) throw new Error('DEVELOPMENT_EXECUTABLE_SECURE_FILES_BINDING_CHANGED');
          const request = bindingRelative.startsWith('.') ? bindingRelative : `./${bindingRelative}`;
          return {
            loader: args.path.endsWith('.ts') ? 'ts' : 'js',
            resolveDir: dirname(args.path),
            contents: parts.join(`require(${JSON.stringify(request)})`),
          };
        });
      },
    };
  }

  async function bundle(entryPoint, outfile, assetRelative, plugins = [], executable = false, secureFilesRoot = defaultSecureFilesRoot) {
    mkdirSync(dirname(outfile), { recursive: true, mode: 0o700 });
    const result = await build({
      entryPoints: [entryPoint],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      packages: 'bundle',
      banner: {
        js: "import { createRequire as __sapilumeCreateRequire } from 'node:module'; const require = __sapilumeCreateRequire(import.meta.url);",
      },
      sourcemap: false,
      legalComments: platform === 'win32' ? 'inline' : 'none',
      charset: 'utf8',
      minifyWhitespace: true,
      metafile: true,
      logLevel: 'silent',
      plugins: [...sqlitePlugins(assetRelative), secureFilesPlugin(outfile, secureFilesRoot), ...plugins],
    });
    validateMetafile(result, entryPoint);
    chmodSync(outfile, executable ? 0o700 : 0o600);
    return result;
  }

  return bundle;
}

export function createGenerationPathsPlugin(coreRoot, corePackageRelative = '../') {
  const pathsSource = resolve(coreRoot, 'src', 'composition', 'paths.ts');
  return {
    name: 'sapilume-generation-paths',
    setup(buildApi) {
      buildApi.onLoad({ filter: /[/\\]composition[/\\]paths\.ts$/ }, (args) => {
        if (resolve(args.path) !== pathsSource) return undefined;
        return {
          loader: 'ts',
          contents: `
            import { fileURLToPath } from 'node:url';
            import { join } from 'node:path';
            export const corePackageDir = fileURLToPath(new URL(${JSON.stringify(corePackageRelative)}, import.meta.url));
            export const corePackageJsonUrl = new URL(${JSON.stringify(`${corePackageRelative}package.json`)}, import.meta.url);
            export const repoRootDir = corePackageDir;
            export const defaultMigrationsDir = join(corePackageDir, 'db', 'global-migrations');
            export const defaultRestoreSchemaClassificationPath = join(corePackageDir, 'db', 'p2-restore-schema-classification.v1.json');
            export const defaultControlCenterUiDir = join(corePackageDir, 'control-center');
            export const databaseBackupEntrypoint = join(corePackageDir, 'core', 'database-backup-entry.js');
            export const databaseCheckpointEntrypoint = join(corePackageDir, 'core',
              process.platform === 'darwin' ? 'database-checkpoint' : 'database-checkpoint-entry.js');
            export const databaseIntegrityEntrypoint = join(corePackageDir, 'core', 'database-integrity-entry.js');
            export const capabilityRuntimeEntrypoint = join(corePackageDir, 'core', 'capability-runtime', 'quickjs-child-entry.blob');
            export const capabilityRuntimeContractFiles = [capabilityRuntimeEntrypoint,
              join(corePackageDir, 'core', 'capability-runtime', 'quickjs-child-entry.cjs'),
              join(corePackageDir, 'core', 'capability-runtime', 'capability_exit.node'),
              join(corePackageDir, 'build', 'Release', 'secure_files.node')];
            export const codexPluginTemplatesDir = join(corePackageDir, 'agent-assets', 'codex-marketplace');
            export const defaultCodexBridgeMainPath = join(corePackageDir, 'agent-assets', 'codex-connector', 'main.js');
            export const defaultWorkBuddyBridgeMainPath = join(corePackageDir, 'agent-assets', 'workbuddy-connector', 'main.js');
            export const defaultClaudeCodeBridgeMainPath = join(corePackageDir, 'agent-assets', 'claude-code-connector', 'main.js');
            export const defaultOpenCodeBridgePluginPath = join(corePackageDir, 'agent-assets', 'opencode-connector', 'plugin.js');
            export const defaultHermesBridgeMainPath = join(corePackageDir, 'agent-assets', 'hermes-connector', 'main.js');
            export const defaultClineBridgePluginPath = join(corePackageDir, 'agent-assets', 'cline-connector', 'plugin.js');
            export const defaultOpenClawBridgePluginPath = join(corePackageDir, 'agent-assets', 'openclaw-connector', 'plugin.js');
            export const defaultWindowsOfficeSandboxLauncherPath = join(corePackageDir, 'build', 'Release', 'windows_office_sandbox_launcher.exe');
          `,
        };
      });
    },
  };
}

/** A library outside generation/core must keep the same supervised child artifacts. */
export function createGenerationWorkerPathsPlugin(coreRoot, outfile, generationRoot) {
  const workers = new Map([
    [resolve(coreRoot, 'src', 'modules', 'context', 'context-worker-pool.ts'), 'context-worker-entry.js'],
    [resolve(coreRoot, 'src', 'modules', 'source-evidence', 'office-worker-pool.ts'), 'office-worker-entry.js'],
    [resolve(coreRoot, 'src', 'modules', 'source-evidence', 'windows-office-worker-pool.ts'), 'office-worker-entry.js'],
  ]);
  return {
    name: 'sapilume-generation-worker-paths',
    setup(buildApi) {
      buildApi.onLoad({ filter: /[/\\](?:context|office|windows-office)-worker-pool\.ts$/ }, (args) => {
        const worker = workers.get(resolve(args.path));
        if (worker === undefined) return undefined;
        const source = readFileSync(args.path, 'utf8');
        const original = `new URL('./worker/${worker}', import.meta.url)`;
        const parts = source.split(original);
        if (parts.length !== 2) throw new Error('DEVELOPMENT_EXECUTABLE_WORKER_BINDING_CHANGED');
        const target = relative(dirname(outfile), join(generationRoot, 'core', 'worker', worker))
          .split(sep)
          .join('/');
        return {
          loader: 'ts',
          resolveDir: dirname(args.path),
          contents: parts.join(`new URL(${JSON.stringify(target)}, import.meta.url)`),
        };
      });
    },
  };
}
