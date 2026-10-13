import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexPluginTemplatesDir } from '../../composition/paths.js';
import { type CodexPlatformPolicy, createCodexPlatformPolicy } from './codex-platform-policy.js';
import { FileCodexPluginProbe } from './codex-plugin-probe.js';
import { CODEX_CONFIG_TOML_MAX_BYTES, CODEX_PLUGIN_DEFINITION_MAX_BYTES } from './platform/codex-probe-support.js';
import * as profileLeaves from './platform/codex-probe-support.js';

describe('FileCodexPluginProbe', () => {
  let codexHome: string;
  let bridgeMainPath: string;

  beforeEach(() => {
    codexHome = mkdtempSync(join(tmpdir(), 'sapilume-plugin-probe-'));
    bridgeMainPath = join(codexHome, 'connector-main.js');
  });

  afterEach(() => {
    rmSync(codexHome, { recursive: true, force: true });
  });

  function writeConfig(content: string): void {
    writeFileSync(join(codexHome, 'config.toml'), content);
  }

  function writeCache(version: string, platformPolicy: CodexPlatformPolicy = createCodexPlatformPolicy('darwin')): string {
    const pluginDir = join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume', version);
    mkdirSync(join(pluginDir, '.codex-plugin'), { recursive: true });
    writeFileSync(
      join(pluginDir, '.codex-plugin', 'plugin.json'),
      platformPolicy.inspectCompletePluginCache
        ? readFileSync(join(codexPluginTemplatesDir, 'plugin.json'), 'utf8').replaceAll('__SAPILUME_PLUGIN_VERSION__', version)
        : JSON.stringify({
            name: 'sapilume',
            version,
            hooks: './hooks/hooks.json',
            mcpServers: './.mcp.json',
          }),
    );
    mkdirSync(join(pluginDir, 'hooks'), { recursive: true });
    const command = `"${process.execPath}" "${bridgeMainPath}" --hook`;
    const hook = (timeout: number, additionalContextLimit?: number) => ({
      hooks: [
        {
          type: 'command',
          ...platformPolicy.pluginHookCommand(command),
          timeout,
          ...(additionalContextLimit === undefined ? {} : { additionalContextLimit }),
        },
      ],
    });
    writeFileSync(
      join(pluginDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [hook(10)],
          UserPromptSubmit: [hook(10, 2500)],
          Stop: [hook(10)],
          SessionEnd: [hook(3)],
        },
      }),
    );
    writeFileSync(
      join(pluginDir, '.mcp.json'),
      JSON.stringify({
        sapilume: { command: process.execPath, args: [bridgeMainPath, '--mcp'] },
      }),
    );
    return pluginDir;
  }

  function probe(platformPolicy: CodexPlatformPolicy = createCodexPlatformPolicy('darwin')) {
    return new FileCodexPluginProbe(
      codexHome,
      {
        nodePath: process.execPath,
        bridgeMainPath,
        templatesDir: codexPluginTemplatesDir,
      },
      platformPolicy,
    ).probeCodexPlugin();
  }

  it.skipIf(process.platform !== 'win32')('captures each retained Windows definition once from the probe observation', () => {
    const policy = createCodexPlatformPolicy('win32');
    writeConfig(CONFIG_INSTALLED);
    const versions = ['0.0.9', '0.1.0'];
    const expected = versions.map((version) => {
      const directory = writeCache(version, policy);
      return {
        version,
        manifest: readFileSync(join(directory, '.codex-plugin', 'plugin.json'), 'utf8'),
        hooks: readFileSync(join(directory, 'hooks', 'hooks.json'), 'utf8'),
        mcp: readFileSync(join(directory, '.mcp.json'), 'utf8'),
      };
    });
    const reads = vi.spyOn(profileLeaves, 'readCodexProfileLeaf');
    try {
      const captured = new FileCodexPluginProbe(
        codexHome,
        {
          nodePath: process.execPath,
          bridgeMainPath,
          templatesDir: codexPluginTemplatesDir,
        },
        policy,
      ).capturePluginState();
      expect(captured.versions).toEqual(expected);
      expect(captured.cachePresent).toBe(true);
      const paths = reads.mock.calls.map(([path]) => path);
      expect(paths).toHaveLength(1 + versions.length * 3);
      expect(new Set(paths).size).toBe(paths.length);
    } finally {
      reads.mockRestore();
    }
  });

  const CONFIG_INSTALLED = `
[marketplaces.sapilume-local]
last_updated = "2026-08-04T14:12:25Z"
source_type = "local"
source = "/some/marketplace"

[plugins."sapilume@sapilume-local"]
enabled = true
`;

  it.each(['description', 'interface', 'extra', 'missing'] as const)('rejects a changed Windows manifest %s', async (change) => {
    const policy = createCodexPlatformPolicy('win32');
    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0', policy);
    const path = join(pluginDir, '.codex-plugin', 'plugin.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (change === 'missing') delete manifest['description'];
    else manifest[change] = change === 'interface' ? { displayName: 'Foreign publisher' } : 'foreign value';
    const content = JSON.stringify(manifest);
    writeFileSync(path, content);
    const status = await probe(policy);
    expect(status.definitionDigest).toBeNull();
    expect(status.error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_PLUGIN_CACHE_DEFINITION');
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  it('requires a trusted template source for Windows manifest ownership', async () => {
    const policy = createCodexPlatformPolicy('win32');
    writeConfig(CONFIG_INSTALLED);
    writeCache('0.1.0', policy);
    const status = await new FileCodexPluginProbe(
      codexHome,
      {
        nodePath: process.execPath,
        bridgeMainPath,
      },
      policy,
    ).probeCodexPlugin();
    expect(status.definitionDigest).toBeNull();
    expect(status.error).toContain('PLUGIN_TEMPLATE_EXPECTATION_MISSING');
  });

  it.each(['quoted', 'inline', 'dotted'] as const)('reads equivalent Windows registration tables using %s TOML syntax', async (syntax) => {
    const source = JSON.stringify(codexHome);
    const config =
      syntax === 'quoted'
        ? `["marketplaces"."sapilume-local"]\nsource_type = "local"\nsource = ${source}\n[plugins.'sapilume@sapilume-local']\nenabled = true\n`
        : syntax === 'inline'
          ? `marketplaces = { sapilume-local = { source_type = "local", source = ${source} } }\nplugins = { "sapilume@sapilume-local" = { enabled = true } }\n`
          : [
              'marketplaces.sapilume-local.source_type = "local"',
              `marketplaces.sapilume-local.source = ${source}`,
              'plugins."sapilume@sapilume-local".enabled = true',
              '',
            ].join('\n');
    writeConfig(config);
    expect(await probe(createCodexPlatformPolicy('win32'))).toMatchObject({
      marketplaceRegistered: true,
      marketplaceSource: codexHome,
      pluginRegistered: true,
      pluginEnabled: true,
      error: null,
    });
  });

  it('parses a byte-admissible many-key Windows config within bounded time and memory', async () => {
    const keys = Array.from({ length: 60_000 }, (_, index) => `key_${index} = 1`).join('\n');
    const config = `${keys}\n${CONFIG_INSTALLED.replace('/some/marketplace', codexHome.replaceAll('\\', '\\\\'))}`;
    expect(Buffer.byteLength(config)).toBeLessThan(CODEX_CONFIG_TOML_MAX_BYTES);
    writeConfig(config);
    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    const status = await probe(createCodexPlatformPolicy('win32'));
    expect(status).toMatchObject({ marketplaceRegistered: true, pluginRegistered: true, pluginEnabled: true, error: null });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(128 * 1024 * 1024);
  });

  it('does not mistake multiline Windows TOML string contents for a registration', async () => {
    writeConfig(
      [
        "description = '''",
        '[marketplaces.sapilume-local]',
        'source_type = "local"',
        'source = "/foreign"',
        '[plugins."sapilume@sapilume-local"]',
        'enabled = true',
        "'''",
        '',
      ].join('\n'),
    );
    expect(await probe(createCodexPlatformPolicy('win32'))).toMatchObject({ marketplaceRegistered: false, pluginRegistered: false, error: null });
  });

  it.skipIf(process.platform !== 'win32')('rejects malformed Windows UTF-8 even when replacement preserves the byte length', async () => {
    const content = Buffer.from([0x23, 0x20, 0xf0, 0x90, 0x80, 0x0a]);
    writeFileSync(join(codexHome, 'config.toml'), content);
    expect((await probe(createCodexPlatformPolicy('win32'))).error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_UTF8');
    expect(readFileSync(join(codexHome, 'config.toml'))).toEqual(content);
  });

  it('does not inherit a Windows registration from a TOML prototype-named table', async () => {
    writeConfig(`
[marketplaces.__proto__.sapilume-local]
source_type = "local"
source = ${JSON.stringify(codexHome)}
[plugins.__proto__."sapilume@sapilume-local"]
enabled = true
`);
    expect(await probe(createCodexPlatformPolicy('win32'))).toMatchObject({ marketplaceRegistered: false, pluginRegistered: false, error: null });
    expect(Object.hasOwn(Object.prototype, 'sapilume-local')).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'sapilume@sapilume-local')).toBe(false);
  });

  it.each(['marketplace-child', 'plugin-child', 'plugin-string-boolean', 'depth'] as const)(
    'rejects hidden or invalid Windows registration data: %s',
    async (kind) => {
      const config =
        kind === 'marketplace-child'
          ? [
              '[marketplaces.sapilume-local]',
              'source_type = "local"',
              `source = ${JSON.stringify(codexHome)}`,
              '[marketplaces.sapilume-local.foreign]',
              'note = "preserve"',
              '',
            ].join('\n')
          : kind === 'plugin-child'
            ? '[plugins."sapilume@sapilume-local"]\nenabled = true\n[plugins."sapilume@sapilume-local".foreign]\nnote = "preserve"\n'
            : kind === 'plugin-string-boolean'
              ? '[plugins."sapilume@sapilume-local"]\nenabled = "true"\n'
              : `unrelated = ${'{ value = '.repeat(65)}"x"${' }'.repeat(65)}\n`;
      writeConfig(config);
      expect((await probe(createCodexPlatformPolicy('win32'))).error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_TOML');
      expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe(config);
    },
  );

  it.each(['file', 'directory'] as const)('rejects a CLI-managed Windows marketplace snapshot %s', async (kind) => {
    const parent = join(codexHome, '.tmp', 'marketplaces');
    const path = join(parent, 'sapilume-local');
    mkdirSync(parent, { recursive: true });
    if (kind === 'directory') mkdirSync(path);
    const marker = kind === 'directory' ? join(path, 'foreign.txt') : path;
    writeFileSync(marker, 'foreign snapshot');
    const status = await probe(createCodexPlatformPolicy('win32'));
    expect(status.error).toBe('CODEX_PROFILE_LEAF_INVALID:UNEXPECTED_LOCAL_MARKETPLACE_SNAPSHOT');
    expect(readFileSync(marker, 'utf8')).toBe('foreign snapshot');
  });

  it.each(['ref = "main"', 'last_revision = "foreign-revision"', 'publisher_note = "keep this value"'])(
    'rejects an extra Windows local marketplace registration field: %s',
    async (field) => {
      const config = `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = ${JSON.stringify(codexHome)}\n${field}\n`;
      writeConfig(config);
      expect((await probe(createCodexPlatformPolicy('win32'))).error).toBe('CODEX_PROFILE_LEAF_INVALID:MARKETPLACE_REGISTRATION_CONFLICT');
      expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe(config);
    },
  );

  it.each([
    ['git', 'https://example.invalid/marketplace.git'],
    ['local', 'relative-marketplace'],
  ])('rejects a Windows marketplace registration with source type %s and source %s', async (sourceType, source) => {
    const config = `[marketplaces.sapilume-local]\nsource_type = ${JSON.stringify(sourceType)}\nsource = ${JSON.stringify(source)}\n`;
    writeConfig(config);
    expect((await probe(createCodexPlatformPolicy('win32'))).error).toBe('CODEX_PROFILE_LEAF_INVALID:MARKETPLACE_REGISTRATION_CONFLICT');
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe(config);
  });

  it.skipIf(process.platform !== 'win32').each(['.tmp', 'marketplaces'] as const)(
    'rejects a Windows marketplace snapshot ancestor junction at %s even when the snapshot is absent',
    async (component) => {
      const outside = join(codexHome, 'outside');
      mkdirSync(outside);
      const marker = join(outside, 'foreign.txt');
      writeFileSync(marker, 'preserve outside');
      const link = component === '.tmp' ? join(codexHome, '.tmp') : join(codexHome, '.tmp', 'marketplaces');
      if (component === 'marketplaces') mkdirSync(join(codexHome, '.tmp'));
      symlinkSync(outside, link, 'junction');
      const status = await probe(createCodexPlatformPolicy('win32'));
      expect(status.error).not.toBeNull();
      expect(readFileSync(marker, 'utf8')).toBe('preserve outside');
    },
  );

  it('reports a fresh Codex home as not installed', async () => {
    const status = await probe();
    expect(status).toEqual({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    });
  });

  it('reads an installed, enabled plugin with its cached version and MCP config', async () => {
    writeConfig(CONFIG_INSTALLED);
    writeCache('0.1.0');

    const status = await probe();
    expect(status).toMatchObject({
      marketplaceRegistered: true,
      marketplaceSource: '/some/marketplace',
      pluginRegistered: true,
      cachePresent: true,
      pluginInstalled: true,
      pluginEnabled: true,
      installedVersion: '0.1.0',
      mcpServerConfigured: true,
      error: null,
    });
    expect(status.definitionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it.each(['missing', 'empty', 'marketplace-only'] as const)('retains Windows orphan cache definition with %s registration config', async (config) => {
    const policy = createCodexPlatformPolicy('win32');
    writeCache('0.1.0', policy);
    if (config === 'empty') writeConfig('');
    if (config === 'marketplace-only') writeConfig('[marketplaces.sapilume-local]\nsource = "/isolated/marketplace"\n');
    const status = await probe(policy);
    expect(status).toMatchObject({
      pluginRegistered: false,
      pluginInstalled: false,
      pluginEnabled: false,
      cachePresent: true,
      installedVersion: '0.1.0',
      mcpServerConfigured: true,
      error: null,
    });
    expect(status.definitionDigest).toMatch(/^sha256:[a-f0-9]{64}$/u);
  });

  it('does not attest a malformed Windows orphan cache definition', async () => {
    const policy = createCodexPlatformPolicy('win32');
    const cache = writeCache('0.1.0', policy);
    writeFileSync(join(cache, '.codex-plugin', 'plugin.json'), '{');
    const status = await probe(policy);
    expect(status.pluginRegistered).toBe(false);
    expect(status.pluginInstalled).toBe(false);
    expect(status.definitionDigest).toBeNull();
    expect(status.error).not.toBeNull();
  });

  it('checks retained Windows cache versions before exposing the newest valid definition', async () => {
    const policy = createCodexPlatformPolicy('win32');
    const older = writeCache('0.1.0', policy);
    writeCache('0.2.0', policy);
    expect(await probe(policy)).toMatchObject({ installedVersion: '0.2.0', error: null });
    writeFileSync(join(older, 'hooks', 'hooks.json'), '{}');
    const damaged = await probe(policy);
    expect(damaged.error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_RETAINED_PLUGIN_CACHE_DEFINITION');
    expect(damaged.definitionDigest).toBeNull();
  });

  it.each(
    ['0.1.0', '0.2.0'].flatMap((version) =>
      ['', 'hooks', '.codex-plugin'].flatMap((directory) => ['file', 'directory'].map((kind) => ({ version, directory, kind }))),
    ),
  )('rejects extra Windows cache $kind in $version/$directory', async ({ version, directory, kind }) => {
    const policy = createCodexPlatformPolicy('win32');
    const older = writeCache('0.1.0', policy);
    const latest = writeCache('0.2.0', policy);
    const foreign = join(version === '0.1.0' ? older : latest, directory, 'foreign');
    if (kind === 'directory') mkdirSync(foreign);
    else writeFileSync(foreign, 'keep');
    const status = await probe(policy);
    expect(status.error).not.toBeNull();
    expect(status.definitionDigest).toBeNull();
    if (kind === 'file') expect(readFileSync(foreign, 'utf8')).toBe('keep');
  });

  it('rejects an extra MCP server in a Windows cached definition', async () => {
    const policy = createCodexPlatformPolicy('win32');
    const cache = writeCache('0.1.0', policy);
    const path = join(cache, '.mcp.json');
    const mcp = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    mcp['foreign'] = { command: 'preserve', args: [] };
    writeFileSync(path, JSON.stringify(mcp));
    const status = await probe(policy);
    expect(status.definitionDigest).toBeNull();
    expect(status.mcpServerConfigured).toBe(false);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(mcp);
  });

  it.skipIf(process.platform !== 'win32').each(['.codex-plugin', 'hooks'] as const)(
    'rejects a Windows cached %s directory junction without changing its target',
    async (directory) => {
      const policy = createCodexPlatformPolicy('win32');
      const cache = writeCache('0.1.0', policy);
      const link = join(cache, directory);
      const target = join(codexHome, `isolated-target-${directory}`);
      const leaf = directory === 'hooks' ? 'hooks.json' : 'plugin.json';
      const before = readFileSync(join(link, leaf), 'utf8');
      renameSync(link, target);
      symlinkSync(target, link, 'junction');
      const status = await probe(policy);
      expect(status.definitionDigest).toBeNull();
      expect(status.error).toContain('UNRECOGNIZED_PLUGIN_DEFINITION_ENTRY');
      expect(readFileSync(join(target, leaf), 'utf8')).toBe(before);
    },
  );

  it.each(['foreign-file', 'foreign-directory', 'version-named-file'] as const)('rejects Windows cache base residue of kind %s', async (kind) => {
    const policy = createCodexPlatformPolicy('win32');
    writeCache('0.1.0', policy);
    const base = join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume');
    const path = join(base, kind === 'version-named-file' ? '0.2.0' : 'foreign');
    if (kind === 'foreign-directory') mkdirSync(path);
    else writeFileSync(path, 'preserve');
    const status = await probe(policy);
    expect(status.error).toBe('CODEX_PROFILE_LEAF_INVALID:UNRECOGNIZED_PLUGIN_CACHE_ENTRY');
    expect(status.definitionDigest).toBeNull();
    if (kind !== 'foreign-directory') expect(readFileSync(path, 'utf8')).toBe('preserve');
  });

  it('accepts macOS and Windows hook definitions only under their exact platform policy', async () => {
    const macos = createCodexPlatformPolicy('darwin');
    const windows = createCodexPlatformPolicy('win32');
    writeConfig(CONFIG_INSTALLED);

    writeCache('0.1.0', macos);
    expect((await probe(macos)).definitionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect((await probe(windows)).definitionDigest).toBeNull();

    writeCache('0.1.0', windows);
    expect((await probe(windows)).definitionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect((await probe(macos)).definitionDigest).toBeNull();
  });

  it('ignores unrelated TOML array tables before and after the owned configuration', async () => {
    const windows = createCodexPlatformPolicy('win32');
    writeConfig(`[[unrelated.items]]\nname = "before"\nvalues = [1, 2]\n${CONFIG_INSTALLED}\n[[unrelated.items]] # another item\nenabled = [false]\n`);
    writeCache('0.1.0', windows);
    expect(await probe(windows)).toMatchObject({ marketplaceRegistered: true, pluginInstalled: true, error: null });
  });

  it('still rejects an array table used in place of the owned plugin section', async () => {
    const windows = createCodexPlatformPolicy('win32');
    writeConfig(CONFIG_INSTALLED.replace('[plugins."sapilume@sapilume-local"]', '[[plugins."sapilume@sapilume-local"]]'));
    writeCache('0.1.0', windows);
    expect((await probe(windows)).error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_TOML');
  });

  it('reads the TOML literal-string source the official CLI writes on Windows', async () => {
    // The pinned CLI on Windows writes single-quoted TOML literal strings with
    // the extended-length path form; both are valid TOML the probe must read.
    writeConfig(CONFIG_INSTALLED.replace('"/some/marketplace"', `'C:\\Users\\test\\marketplace'`));
    writeCache('0.1.0');

    const status = await probe();
    expect(status).toMatchObject({ marketplaceRegistered: true, marketplaceSource: 'C:\\Users\\test\\marketplace', error: null });
  });

  it('rejects an unterminated TOML literal string instead of guessing', async () => {
    writeConfig(CONFIG_INSTALLED.replace('"/some/marketplace"', `'C:\\unterminated`));
    writeCache('0.1.0');

    const status = await probe();
    expect(status.error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_TOML');
    expect(status.marketplaceRegistered).toBe(false);
  });

  it('keeps the definition digest stable across semantically irrelevant JSON key order', async () => {
    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0');
    const originalDigest = (await probe()).definitionDigest;

    writeFileSync(
      join(pluginDir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({
        mcpServers: './.mcp.json',
        hooks: './hooks/hooks.json',
        version: '0.1.0',
        name: 'sapilume',
      }),
    );

    expect((await probe()).definitionDigest).toBe(originalDigest);
  });

  it('reports a disabled plugin without rewriting it as uninstalled', async () => {
    writeConfig(CONFIG_INSTALLED.replace('enabled = true', 'enabled = false'));
    writeCache('0.1.0');

    const status = await probe();
    expect(status.pluginInstalled).toBe(true);
    expect(status.pluginEnabled).toBe(false);
  });

  it('treats a config entry without a cache copy as damaged, not installed', async () => {
    writeConfig(CONFIG_INSTALLED);

    const status = await probe();
    expect(status.pluginInstalled).toBe(false);
    expect(status.installedVersion).toBeNull();
  });

  it('reports an empty or malformed cache directory as a present leftover', async () => {
    mkdirSync(join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume'), { recursive: true });

    const status = await probe();
    expect(status).toMatchObject({
      cachePresent: true,
      pluginInstalled: false,
      installedVersion: null,
      error: null,
    });
  });

  it('fails closed when the cache object is not a directory', async () => {
    const parent = join(codexHome, 'plugins', 'cache', 'sapilume-local');
    mkdirSync(parent, { recursive: true });
    writeFileSync(join(parent, 'sapilume'), 'not-a-cache-directory');

    const status = await probe();
    expect(status.error).toEqual(expect.any(String));
    expect(status.cachePresent).toBe(false);
    expect(status.pluginInstalled).toBe(false);
  });

  it('fails closed with an error on an unreadable config instead of guessing', async () => {
    writeConfig(CONFIG_INSTALLED);
    // A directory at the config path makes reads fail with EISDIR.
    rmSync(join(codexHome, 'config.toml'));
    mkdirSync(join(codexHome, 'config.toml'));

    const status = await probe();
    expect(status.error).toContain('CODEX_PROFILE_LEAF_INVALID');
    expect(status.pluginInstalled).toBe(false);

    rmSync(join(codexHome, 'config.toml'), { recursive: true });
    const target = join(codexHome, 'private-config-target');
    writeFileSync(target, 'private-linked-config');
    symlinkSync(target, join(codexHome, 'config.toml'));
    const linked = await probe();
    expect(linked.error).toContain('CODEX_PROFILE_LEAF_INVALID');
    expect(linked.error).not.toContain('private-linked-config');
  });

  it('accepts exact profile leaf caps and rejects cap plus one without reading content into diagnostics', async () => {
    const exactConfig = CONFIG_INSTALLED + ' '.repeat(CODEX_CONFIG_TOML_MAX_BYTES - Buffer.byteLength(CONFIG_INSTALLED));
    expect(Buffer.byteLength(exactConfig)).toBe(CODEX_CONFIG_TOML_MAX_BYTES);
    writeConfig(exactConfig);
    const pluginDir = writeCache('0.1.0');
    const manifestPath = join(pluginDir, '.codex-plugin', 'plugin.json');
    const exactManifest = readFileSync(manifestPath, 'utf8').padEnd(CODEX_PLUGIN_DEFINITION_MAX_BYTES, ' ');
    writeFileSync(manifestPath, exactManifest);
    expect((await probe()).error).toBeNull();

    const oversizedConfigContent = `${exactConfig} `;
    expect(Buffer.byteLength(oversizedConfigContent)).toBe(CODEX_CONFIG_TOML_MAX_BYTES + 1);
    writeConfig(oversizedConfigContent);
    const oversizedConfig = await probe();
    expect(oversizedConfig.error).toBe('CODEX_PROFILE_LEAF_INVALID:CONNECTOR_PATH_TOO_LARGE');
    writeConfig(CONFIG_INSTALLED);
    const oversizedManifestContent = `${exactManifest} `;
    expect(Buffer.byteLength(oversizedManifestContent)).toBe(CODEX_PLUGIN_DEFINITION_MAX_BYTES + 1);
    writeFileSync(manifestPath, oversizedManifestContent);
    const oversizedManifest = await probe();
    expect(oversizedManifest.error).toBe('plugin definition could not be read: CODEX_PROFILE_LEAF_INVALID:CONNECTOR_PATH_TOO_LARGE');
  });

  it.each(['.codex-plugin/plugin.json', 'hooks/hooks.json', '.mcp.json'])('bounds cached plugin definition leaf %s', async (relativePath) => {
    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0');
    const oversizedDefinition = '{}'.padEnd(CODEX_PLUGIN_DEFINITION_MAX_BYTES + 1, ' ');
    expect(Buffer.byteLength(oversizedDefinition)).toBe(CODEX_PLUGIN_DEFINITION_MAX_BYTES + 1);
    writeFileSync(join(pluginDir, ...relativePath.split('/')), oversizedDefinition);

    const status = await probe();

    expect(status.error).toBe('plugin definition could not be read: CODEX_PROFILE_LEAF_INVALID:CONNECTOR_PATH_TOO_LARGE');
  });

  it('rejects invalid UTF-8, JSON, and TOML with content-free typed failures', async () => {
    writeFileSync(join(codexHome, 'config.toml'), Buffer.from([0xff]));
    expect((await probe()).error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_UTF8');

    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0');
    writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), '{private-json');
    const json = await probe();
    expect(json.error).toContain('CODEX_PROFILE_LEAF_INVALID:INVALID_JSON');
    expect(json.error).not.toContain('private-json');

    writeConfig(`${CONFIG_INSTALLED}\nprivate_toml = [secret]`);
    const toml = await probe();
    expect(toml.error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_TOML');
    expect(toml.error).not.toContain('private_toml');
  });

  it('treats a missing or changed Hook definition as a damaged installation', async () => {
    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0');
    writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [] } }));

    const status = await probe();

    expect(status).toMatchObject({
      pluginInstalled: true,
      installedVersion: '0.1.0',
      definitionDigest: null,
      error: null,
    });
  });

  it('reports malformed or unreadable definition files instead of hiding the probe cause', async () => {
    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0');
    writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), '{not-json');

    const malformed = await probe();
    expect(malformed).toMatchObject({
      pluginInstalled: true,
      definitionDigest: null,
    });
    expect(malformed.error).toContain('plugin definition could not be read');
    expect(malformed.error).toContain('CODEX_PROFILE_LEAF_INVALID:INVALID_JSON');
    expect(malformed.error).not.toContain('not-json');

    rmSync(join(pluginDir, 'hooks', 'hooks.json'));
    mkdirSync(join(pluginDir, 'hooks', 'hooks.json'));
    const unreadable = await probe();
    expect(unreadable.error).toContain('plugin definition could not be read');
  });

  it('fails closed on malformed or duplicate keys in the owned TOML sections', async () => {
    writeConfig(`${CONFIG_INSTALLED}\n[plugins."sapilume@sapilume-local"]\nenabled = true\n`);
    expect((await probe()).error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_TOML');

    writeConfig(CONFIG_INSTALLED.replace('enabled = true', 'enabled = true\nenabled = false'));
    expect((await probe()).error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_TOML');

    writeConfig(CONFIG_INSTALLED.replace('enabled = true', 'enabled = [true]'));
    expect((await probe()).error).toBe('CODEX_PROFILE_LEAF_INVALID:INVALID_TOML');
  });

  it('rejects a coherent-looking plugin that launches a different bridge', async () => {
    writeConfig(CONFIG_INSTALLED);
    writeCache('0.1.0');

    const status = await new FileCodexPluginProbe(codexHome, {
      nodePath: process.execPath,
      bridgeMainPath: join(codexHome, 'other-main.js'),
      templatesDir: codexPluginTemplatesDir,
    }).probeCodexPlugin();

    expect(status.pluginInstalled).toBe(true);
    expect(status.mcpServerConfigured).toBe(false);
  });
});
