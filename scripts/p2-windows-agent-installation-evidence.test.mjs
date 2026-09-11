import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { installedAgentTreeInventory, verifyWindowsAgentCellDescriptor, writeWindowsAgentCellDescriptor } from './p2-windows-agent-installation-evidence.mjs';

const identity = Object.freeze({ suite: 'codex', executable: 'codex.cmd', sourceIdentity: '@openai/codex@0.146.0', inventoryDigest: null });

test('binds the executable bytes and complete installed tree, excluding only its own descriptor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-installed-agent-'));
  try {
    const executable = join(root, 'codex.cmd');
    const source = Buffer.from('frozen dependency graph\n');
    writeFileSync(executable, 'pinned executable\n');
    mkdirSync(join(root, 'node_modules', 'dependency'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'dependency', 'index.js'), 'export default 1;\n');
    writeFileSync(join(root, 'agent-inventory.json'), source);
    const { createHash } = await import('node:crypto');
    const expected = { ...identity, inventoryDigest: createHash('sha256').update(source).digest('hex') };
    const before = installedAgentTreeInventory(root);
    writeWindowsAgentCellDescriptor(root, executable, expected);
    assert.deepEqual(installedAgentTreeInventory(root), before);
    assert.equal(verifyWindowsAgentCellDescriptor(root, expected).executable.sha256.length, 64);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects executable and dependency mutations independently', async (t) => {
  const { createHash } = await import('node:crypto');
  const roots = [];
  if (process.platform === 'win32')
    t.after(() => {
      const failures = [];
      for (const root of roots) {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Agent evidence fixture cleanup failed');
    });
  const make = () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-installed-agent-'));
    if (process.platform === 'win32') roots.push(root);
    const executable = join(root, 'codex.cmd');
    const source = Buffer.from('frozen dependency graph\n');
    writeFileSync(executable, 'pinned executable\n');
    mkdirSync(join(root, 'node_modules', 'dependency'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'dependency', 'index.js'), 'export default 1;\n');
    writeFileSync(join(root, 'agent-inventory.json'), source);
    const expected = { ...identity, inventoryDigest: createHash('sha256').update(source).digest('hex') };
    writeWindowsAgentCellDescriptor(root, executable, expected);
    return { root, executable, expected };
  };
  const executableMutation = make();
  const dependencyMutation = make();
  try {
    writeFileSync(executableMutation.executable, 'foreign executable\n');
    assert.throws(() => verifyWindowsAgentCellDescriptor(executableMutation.root, executableMutation.expected), /complete installed tree/u);
    writeFileSync(join(dependencyMutation.root, 'node_modules', 'dependency', 'index.js'), 'export default 2;\n');
    assert.throws(() => verifyWindowsAgentCellDescriptor(dependencyMutation.root, dependencyMutation.expected), /complete installed tree/u);
  } finally {
    if (process.platform !== 'win32') {
      rmSync(executableMutation.root, { recursive: true, force: true });
      rmSync(dependencyMutation.root, { recursive: true, force: true });
    }
  }
});
