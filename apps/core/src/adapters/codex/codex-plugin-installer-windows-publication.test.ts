import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath } from '../../composition/paths.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CodexPluginInstaller } from './codex-plugin-installer.js';

const installerFaults = vi.hoisted(() => ({
  beforeMkdir: null as ((path: string, create: (path: string) => void) => void) | null,
  beforePublish: null as ((source: string, destination: string) => void) | null,
  afterPublish: null as ((source: string, destination: string) => void) | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    mkdirSync: ((...args: Parameters<typeof original.mkdirSync>) => {
      const target = typeof args[0] === 'string' ? args[0] : '';
      installerFaults.beforeMkdir?.(target, (path) => {
        original.mkdirSync(path);
      });
      return (original.mkdirSync as (...inner: unknown[]) => unknown)(...(args as unknown[]));
    }) as typeof original.mkdirSync,
  };
});

vi.mock('@sapilume/agent-connector-bridge/secure-native-files', async (importOriginal) => {
  const original = await importOriginal<typeof import('@sapilume/agent-connector-bridge/secure-native-files')>();
  const native = Object.create(original.secureNativeFiles) as typeof original.secureNativeFiles;
  const publish = original.secureNativeFiles.publishWindowsDirectoryIfIdentity;
  Object.defineProperty(native, 'publishWindowsDirectoryIfIdentity', {
    value: ((...args: Parameters<typeof publish>) => {
      const [source, destination] = args;
      installerFaults.beforePublish?.(source, destination);
      const result = publish(...args);
      installerFaults.afterPublish?.(source, destination);
      return result;
    }) as typeof publish,
  });
  return { ...original, secureNativeFiles: native };
});

afterEach(() => {
  installerFaults.beforeMkdir = null;
  installerFaults.beforePublish = null;
  installerFaults.afterPublish = null;
});

describe('CodexPluginInstaller Windows marketplace publication', () => {
  it.skipIf(process.platform !== 'win32').each(['previous', 'target'] as const)(
    'restores the original Windows render when publication reports failure after moving to %s',
    (phase) => {
      const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-publish-result-'));
      try {
        const target = join(scratch, 'marketplace');
        const installer = new CodexPluginInstaller(
          { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
          {
            run: async () => {
              throw new Error('render must not invoke CLI');
            },
          },
          createCodexPlatformPolicy('win32'),
        );
        installer.renderMarketplace(target);
        const original = secureNativeFiles.describeDirectory(target, false);
        const primary = new Error('publication failed after the move');
        let injected = false;
        installerFaults.afterPublish = (_source, destination) => {
          if (!injected && destination === (phase === 'previous' ? `${target}.previous` : target)) {
            injected = true;
            throw primary;
          }
        };
        expect(() => installer.renderMarketplace(target)).toThrow(primary);
        expect(injected).toBe(true);
        expect(existsSync(target)).toBe(true);
        const restored = secureNativeFiles.describeDirectory(target, false);
        expect([restored.dev, restored.ino]).toEqual([original.dev, original.ino]);
        for (const file of installer.marketplaceDefinition(target).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
        expect(existsSync(`${target}.rendering`)).toBe(false);
        expect(existsSync(`${target}.previous`)).toBe(false);
      } finally {
        installerFaults.afterPublish = null;
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'win32').each(['source-occupied', 'destination-replaced'] as const)(
    'preserves both trees when Windows publication rollback is %s',
    (conflict) => {
      const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollback-conflict-'));
      try {
        const target = join(scratch, 'marketplace');
        const previous = `${target}.previous`;
        const installer = new CodexPluginInstaller(
          { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
          {
            run: async () => {
              throw new Error('render must not invoke CLI');
            },
          },
          createCodexPlatformPolicy('win32'),
        );
        installer.renderMarketplace(target);
        const original = secureNativeFiles.describeDirectory(target, false);
        const primary = new Error('publication failed after the move');
        let injected = false;
        installerFaults.afterPublish = (_source, destination) => {
          if (!injected && destination === previous) {
            injected = true;
            if (conflict === 'destination-replaced') renameSync(previous, `${previous}.retained`);
            const foreign = conflict === 'source-occupied' ? target : previous;
            mkdirSync(foreign);
            writeFileSync(join(foreign, 'foreign.txt'), 'preserve');
            throw primary;
          }
        };
        let failure: unknown;
        try {
          installer.renderMarketplace(target);
        } catch (error) {
          failure = error;
        }
        expect(injected).toBe(true);
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors[0]).toBe(primary);
        expect((failure as AggregateError).errors).toHaveLength(2);
        const retained = conflict === 'source-occupied' ? previous : `${previous}.retained`;
        const identity = secureNativeFiles.describeDirectory(retained, false);
        expect([identity.dev, identity.ino]).toEqual([original.dev, original.ino]);
        for (const file of installer.marketplaceDefinition(retained).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
        expect(readFileSync(join(conflict === 'source-occupied' ? target : previous, 'foreign.txt'), 'utf8')).toBe('preserve');
        expect(existsSync(`${target}.rendering`)).toBe(false);
        if (conflict === 'destination-replaced') expect(existsSync(target)).toBe(false);
      } finally {
        installerFaults.afterPublish = null;
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'win32')('rejects a Windows render source replaced after ownership inspection', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-publish-race-'));
    const target = join(scratch, 'marketplace');
    const staging = `${target}.rendering`;
    let injected = false;
    installerFaults.beforePublish = (source) => {
      if (!injected) {
        injected = true;
        renameSync(source, `${source}.retained`);
        mkdirSync(source);
        writeFileSync(join(source, 'foreign.txt'), 'preserve');
      }
    };
    try {
      const installer = new CodexPluginInstaller(
        { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
        {
          run: async () => {
            throw new Error('render must not invoke CLI');
          },
        },
        createCodexPlatformPolicy('win32'),
      );
      expect(() => installer.renderMarketplace(target)).toThrow(AggregateError);
      expect(injected).toBe(true);
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(join(staging, 'foreign.txt'), 'utf8')).toBe('preserve');
      for (const file of installer.marketplaceDefinition(`${staging}.retained`).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
    } finally {
      installerFaults.beforePublish = null;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('preserves a Windows staging directory acquired by another writer before mkdir', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-staging-race-'));
    const target = join(scratch, 'marketplace');
    const staging = `${target}.rendering`;
    const primary = Object.assign(new Error('staging already acquired'), { code: 'EEXIST' });
    installerFaults.beforeMkdir = (path, create) => {
      if (path === staging) {
        create(staging);
        writeFileSync(join(staging, 'foreign.txt'), 'keep');
        throw primary;
      }
    };
    try {
      const installer = new CodexPluginInstaller(
        { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
        {
          run: async () => {
            throw new Error('render must not invoke CLI');
          },
        },
        createCodexPlatformPolicy('win32'),
      );
      let failure: unknown;
      try {
        installer.renderMarketplace(target);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBe(primary);
      expect(readFileSync(join(staging, 'foreign.txt'), 'utf8')).toBe('keep');
      expect(existsSync(target)).toBe(false);
    } finally {
      installerFaults.beforeMkdir = null;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
