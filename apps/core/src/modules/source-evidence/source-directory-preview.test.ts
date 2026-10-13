import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directoryScan } from '../../platform/directory-scan.js';
import { previewDirectoryTree } from './source-directory-scan-fs.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'sapilume-directory-preview-'));
  roots.push(base);
  const root = join(base, 'chosen');
  mkdirSync(root);
  const identity = lstatSync(root, { bigint: true });
  return {
    base,
    root,
    input: {
      rootPath: root,
      rootDev: String(identity.dev),
      rootIno: String(identity.ino),
      maxBytes: 1024,
      maxEntries: 100,
      supportedExtensions: new Set(['md']),
    },
  };
}
function trackHandles() {
  const opened = new Set<unknown>();
  const open = directoryScan.open;
  const close = directoryScan.close;
  vi.spyOn(directoryScan, 'open').mockImplementation((...args) => {
    const h = open(...args);
    opened.add(h);
    return h;
  });
  vi.spyOn(directoryScan, 'close').mockImplementation((h) => {
    close(h);
    opened.delete(h);
  });
  return opened;
}
describe('directory authorization preview identity and resource boundaries', () => {
  it.each(['root', 'child'] as const)('does not follow a replaced %s directory', async (target) => {
    const f = fixture();
    const child = join(f.root, 'child');
    mkdirSync(child);
    const outside = join(f.base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'outside.md'), 'synthetic outside');
    const handles = trackHandles();
    let replaced = false;
    const stat = directoryScan.stat;
    const page = directoryScan.page;
    const replace = (path: string) => {
      renameSync(path, `${path}-old`);
      symlinkSync(outside, path, process.platform === 'win32' ? 'junction' : 'dir');
      replaced = true;
    };
    if (target === 'child')
      vi.spyOn(directoryScan, 'stat').mockImplementation((h, leaf) => {
        const result = stat(h, leaf);
        if (!replaced && join(h.path, leaf) === child) replace(child);
        return result;
      });
    else
      vi.spyOn(directoryScan, 'page').mockImplementation((h) => {
        const result = page(h);
        if (!replaced) replace(f.root);
        return result;
      });
    const result = await previewDirectoryTree(f.input);
    expect(replaced).toBe(true);
    expect(result.supportedFiles).toBe(0);
    expect(result.unreadableDirectories).toBeGreaterThan(0);
    expect(handles.size).toBe(0);
  });
  it('stops before requesting another native page once the entry budget is consumed', async () => {
    const f = fixture();
    writeFileSync(join(f.root, 'one.md'), 'synthetic');
    const handles = trackHandles();
    const page = vi.spyOn(directoryScan, 'page').mockReturnValue(['one.md']);
    const result = await previewDirectoryTree({ ...f.input, maxEntries: 1 });
    expect(result).toMatchObject({ supportedFiles: 1, truncated: true });
    expect(page).toHaveBeenCalledTimes(1);
    expect(handles.size).toBe(0);
  });
  it('closes held handles when cancellation arrives after native enumeration', async () => {
    const f = fixture();
    const handles = trackHandles();
    const controller = new AbortController();
    const page = directoryScan.page;
    vi.spyOn(directoryScan, 'page').mockImplementation((h) => {
      const result = page(h);
      controller.abort(new Error('preview replaced'));
      return result;
    });
    await expect(previewDirectoryTree({ ...f.input, signal: controller.signal })).rejects.toThrow('preview replaced');
    expect(handles.size).toBe(0);
  });
});
