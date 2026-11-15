import { rootIdentityV1 } from './fs-target-discipline.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeArtifactRoot } from './artifact-materializer.js';
import {
  ArtifactMaterializationRetirementPending,
  finishArtifactMaterializationScope,
  artifactMaterializationRetirements,
} from './artifact-materialization-retirement.js';
import { canonicalArtifactSecurityPlatformPolicy } from './artifact-security-platform-policy.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-await-source-'));
  const parentRoot = mkdtempSync(join(tmpdir(), 'sapilume-artifact-await-target-'));
  roots.push(source, parentRoot);
  const sourcePath = join(source, 'entry');
  writeFileSync(sourcePath, 'entry', { mode: 0o600 });
  if (process.platform === 'win32') {
    secureNativeFiles.sealWindowsOwnerOnlyPath(source, true);
    secureNativeFiles.sealWindowsOwnerOnlyPath(parentRoot, true);
    secureNativeFiles.sealWindowsOwnerOnlyPath(sourcePath, false);
  }
  return {
    parentRoot,
    destinationLeaf: 'generation',
    files: [{ sourcePath, path: 'entry', bytes: 5, sha256: createHash('sha256').update('entry').digest('hex'), modeClass: 'REGULAR_0644' as const }],
    inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1' as const,
    inventoryFields: {},
    copySecurity: canonicalArtifactSecurityPlatformPolicy.artifactCopy,
    platform: process.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
  };
}

describe('artifact asynchronous validation boundary', () => {
  it('lets the actual event loop observe a completed file before copying the next file', async () => {
    const input = fixture();
    const files = [...input.files, { ...input.files[0]!, path: 'second' }];
    const stagingLeaf = 'copy-boundary';
    const staging = join(input.parentRoot, stagingLeaf);
    let finishValidation!: () => void;
    const validation = new Promise<void>((resolve) => {
      finishValidation = resolve;
    });
    const observed = new Promise<{ first: boolean; second: boolean; published: boolean }>((resolve) => {
      setImmediate(() =>
        resolve({
          first: existsSync(join(staging, 'entry')),
          second: existsSync(join(staging, 'second')),
          published: existsSync(join(input.parentRoot, input.destinationLeaf)),
        }),
      );
    });
    const preparing = materializeArtifactRoot({ ...input, files, stagingLeaf, validateStaging: () => validation });
    let actual: Awaited<typeof observed>;
    try {
      actual = await observed;
    } finally {
      finishValidation();
    }
    const prepared = await preparing;
    expect(actual).toEqual({ first: true, second: false, published: false });
    expect(prepared.files.map((file) => file.path)).toEqual(['entry', 'second']);
    expect(readFileSync(join(prepared.root, 'entry'), 'utf8')).toBe('entry');
    expect(readFileSync(join(prepared.root, 'second'), 'utf8')).toBe('entry');
    expect(existsSync(staging)).toBe(false);
  });

  it('keeps the admitted finite source descriptors when the caller mutates its array during yield', async () => {
    const input = fixture();
    const files = [...input.files, { ...input.files[0]!, path: 'second' }];
    const changed = new Promise<void>((resolve) => {
      setImmediate(() => {
        files[1]!.path = 'changed';
        files[1]!.bytes = 0;
        files.push({ ...input.files[0]!, path: 'added' });
        resolve();
      });
    });
    const prepared = await materializeArtifactRoot({ ...input, files });
    await changed;
    expect(prepared.files.map((file) => file.path)).toEqual(['entry', 'second']);
    expect(readFileSync(join(prepared.root, 'second'), 'utf8')).toBe('entry');
    expect(readdirSync(prepared.root).sort()).toEqual(['entry', 'second']);
  });

  it.each(['parent', 'staging', 'nested', 'ancestor', 'uncreated'] as const)(
    'does not copy into or delete a replaced %s between files',
    async (replacement) => {
      const input = fixture();
      const nested = replacement === 'nested' || replacement === 'ancestor';
      const prefix = replacement === 'ancestor' ? 'nested/leaf/' : nested ? 'nested/' : '';
      const files = [
        { ...input.files[0]!, path: `${prefix}entry` },
        { ...input.files[0]!, path: replacement === 'uncreated' ? 'nested/second' : `${prefix}second` },
      ];
      const stagingLeaf = 'copy-boundary';
      const target = replacement === 'parent' ? input.parentRoot : join(input.parentRoot, stagingLeaf, ...(replacement === 'staging' ? [] : ['nested']));
      const displaced = `${target}-displaced`;
      if (replacement === 'parent') roots.push(displaced);
      let finishValidation!: () => void;
      const validation = new Promise<void>((resolve) => {
        finishValidation = resolve;
      });
      const replaced = new Promise<void>((resolve, reject) => {
        setImmediate(() => {
          try {
            if (replacement !== 'uncreated') renameSync(target, displaced);
            mkdirSync(target, { mode: 0o700 });
            if (replacement === 'ancestor') renameSync(join(displaced, 'leaf'), join(target, 'leaf'));
            if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(target, true);
            writeFileSync(join(target, 'foreign'), 'retain', { mode: 0o600 });
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
      const preparing = materializeArtifactRoot({ ...input, files, stagingLeaf, validateStaging: () => validation });
      const outcome = preparing.then(
        () => 'FULFILLED',
        () => 'REJECTED',
      );
      try {
        await replaced;
      } finally {
        finishValidation();
        await outcome;
      }
      expect(await outcome).toBe('REJECTED');
      expect(readdirSync(target).sort()).toEqual(replacement === 'ancestor' ? ['foreign', 'leaf'] : ['foreign']);
      expect(existsSync(join(input.parentRoot, stagingLeaf, ...files[1]!.path.split('/')))).toBe(false);
      expect(readFileSync(join(target, 'foreign'), 'utf8')).toBe('retain');
      expect(existsSync(join(input.parentRoot, input.destinationLeaf))).toBe(false);
    },
  );

  it.each(['replaced', 'added'] as const)('preserves a foreign %s file when a copy fails after yielding', async (change) => {
    const input = fixture();
    const stagingLeaf = 'copy-file-boundary';
    const staging = join(input.parentRoot, stagingLeaf);
    const target = join(staging, change === 'replaced' ? 'entry' : 'foreign');
    const replaced = new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        try {
          if (change === 'replaced') renameSync(target, join(input.parentRoot, 'displaced-entry'));
          writeFileSync(target, 'foreign', { mode: 0o600 });
          if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(target, false);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    const preparing = materializeArtifactRoot({ ...input, stagingLeaf, files: [...input.files, { ...input.files[0]!, path: 'second' }] });
    const outcome = preparing.then(
      () => 'FULFILLED',
      () => 'REJECTED',
    );
    await replaced;
    expect(await outcome).toBe('REJECTED');
    expect(readFileSync(target, 'utf8')).toBe('foreign');
    expect(existsSync(join(input.parentRoot, input.destinationLeaf))).toBe(false);
  });

  it.each([false, true])('rejects an existing root moved under a replaced parent after await, expected parent=%s', async (frozen) => {
    const input = fixture();
    const expectedParent = frozen ? rootIdentityV1(input.parentRoot, Error, input.platform) : undefined;
    await materializeArtifactRoot(input);
    const displaced = `${input.parentRoot}-displaced`;
    roots.push(displaced);
    await expect(
      materializeArtifactRoot({
        ...input,
        expectedParent,
        acceptExisting: true,
        validateStaging: async () => {
          await Promise.resolve();
          renameSync(input.parentRoot, displaced);
          mkdirSync(input.parentRoot, { mode: 0o700 });
          if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(input.parentRoot, true);
          renameSync(join(displaced, 'generation'), join(input.parentRoot, 'generation'));
          writeFileSync(join(input.parentRoot, 'foreign'), 'retain', { mode: 0o600 });
        },
      }),
    ).rejects.toThrow();
    expect(readFileSync(join(input.parentRoot, 'foreign'), 'utf8')).toBe('retain');
    expect(readFileSync(join(input.parentRoot, 'generation', 'entry'), 'utf8')).toBe('entry');
  });

  it.each([false, true])('rejects file drift after asynchronous validation, existing=%s', async (existing) => {
    const input = fixture();
    if (existing) await materializeArtifactRoot(input);
    await expect(
      materializeArtifactRoot({
        ...input,
        acceptExisting: existing,
        validateStaging: async (root) => {
          await Promise.resolve();
          writeFileSync(join(root, 'entry'), 'other');
        },
      }),
    ).rejects.toThrow('changed during attestation');
    if (existing) expect(readFileSync(join(input.parentRoot, 'generation', 'entry'), 'utf8')).toBe('other');
    else expect(readdirSync(input.parentRoot)).toEqual([]);
  });

  it('retains staging and the caller lock until the unconfirmed child closes, then cleans before releasing', async () => {
    const input = fixture();
    let close!: () => void;
    const child = new ArtifactMaterializationRetirementPending(
      new Promise<void>((resolve) => {
        close = resolve;
      }),
      new Error('child not closed'),
    );
    let staging = '';
    let released = false;
    let failure: unknown;
    try {
      await materializeArtifactRoot({
        ...input,
        validateStaging: async (root) => {
          staging = root;
          throw child;
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ArtifactMaterializationRetirementPending);
    let scope: unknown;
    try {
      finishArtifactMaterializationScope({ error: failure }, () => {
        expect(existsSync(staging)).toBe(false);
        released = true;
      });
    } catch (error) {
      scope = error;
    }
    expect(existsSync(staging)).toBe(true);
    expect(existsSync(join(input.parentRoot, 'generation'))).toBe(false);
    expect(released).toBe(false);
    const pending = artifactMaterializationRetirements(scope);
    expect(pending.inspectionIncomplete).toBe(false);
    expect(pending.retirements).toHaveLength(1);
    close();
    await Promise.all(pending.retirements.map((item) => item.retirement));
    expect(released).toBe(true);
    expect(readdirSync(input.parentRoot)).toEqual([]);
  });

  it('keeps staging unpublished until validation settles and cleans a late validation failure', async () => {
    const input = fixture();
    const failure = new Error('runtime validation failed');
    let rejectValidation!: (error: Error) => void;
    const validation = new Promise<void>((_resolve, reject) => {
      rejectValidation = reject;
    });
    void validation.catch(() => undefined);
    let started = false;
    let enterValidation!: () => void;
    const enteredValidation = new Promise<void>((resolve) => {
      enterValidation = resolve;
    });
    const result = Promise.resolve(
      materializeArtifactRoot({
        ...input,
        validateStaging: () => {
          started = true;
          enterValidation();
          return validation;
        },
      }),
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await enteredValidation;
      expect(started).toBe(true);
      expect(existsSync(join(input.parentRoot, input.destinationLeaf))).toBe(false);
    } finally {
      rejectValidation(failure);
      await result;
    }
    expect(await result).toEqual({ error: failure });
    expect(readdirSync(input.parentRoot)).toEqual([]);
  });

  it('awaits validation of an existing exact generation before reporting it accepted', async () => {
    const input = fixture();
    const initial = await materializeArtifactRoot(input);
    let finishValidation!: () => void;
    const validation = new Promise<void>((resolve) => {
      finishValidation = resolve;
    });
    let returned = false;
    const result = Promise.resolve(materializeArtifactRoot({ ...input, acceptExisting: true, validateStaging: () => validation })).then((value) => {
      returned = true;
      return value;
    });
    try {
      await Promise.resolve();
      expect(returned).toBe(false);
    } finally {
      finishValidation();
      await result;
    }
    expect((await result).inventoryDigest).toBe(initial.inventoryDigest);
    expect(readFileSync(join(initial.root, 'entry'), 'utf8')).toBe('entry');
  });
});
