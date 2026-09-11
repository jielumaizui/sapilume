import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { afterEach } from 'node:test';

import { expectedWindowsAgentCellIdentity } from './install-p2-windows-agent.mjs';
import { writeWindowsAgentCellDescriptor } from './p2-windows-agent-installation-evidence.mjs';
import { readAgentLockInventory } from './p2-windows-agent-inventory.mjs';
import { verifyWindowsAgentCellEvidence } from './p2-windows-ci-receipt.mjs';

const roots = [];

function codexEvidence() {
  const runnerTemp = mkdtempSync(join(tmpdir(), 'sapilume-agent-receipt-'));
  roots.push(runnerTemp);
  const prefix = join(runnerTemp, 'sapilume-agent-cli');
  mkdirSync(prefix);
  const expected = expectedWindowsAgentCellIdentity('codex');
  const executable = join(prefix, expected.executable);
  writeFileSync(executable, 'pinned Codex shim');
  writeFileSync(join(prefix, 'agent-inventory.json'), readAgentLockInventory('codex').bytes);
  mkdirSync(join(prefix, 'npm-agent-project', 'node_modules'), { recursive: true });
  const dependency = join(prefix, 'npm-agent-project', 'node_modules', 'dependency.js');
  writeFileSync(dependency, 'export default 1;\n');
  writeWindowsAgentCellDescriptor(prefix, executable, expected);
  return { runnerTemp, prefix, executable, dependency, expected };
}

afterEach(() => {
  if (process.platform === 'win32') {
    const failures = [];
    for (const root of roots.splice(0)) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'script fixture cleanup failed');
    return;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('rebinds Agent receipt evidence to source inventory, executable bytes, and complete installed tree', () => {
  const { runnerTemp, expected } = codexEvidence();
  const evidence = verifyWindowsAgentCellEvidence('codex', runnerTemp);
  assert.equal(evidence.sourceInventorySha256, expected.inventoryDigest);
  assert.match(evidence.executable.sha256, /^[a-f0-9]{64}$/u);
  assert.match(evidence.installation.treeSha256, /^[a-f0-9]{64}$/u);
});

test('rejects source inventory, executable, and dependency-tree tampering independently', () => {
  const sourceTamper = codexEvidence();
  writeFileSync(join(sourceTamper.prefix, 'agent-inventory.json'), 'foreign inventory\n');
  assert.throws(() => verifyWindowsAgentCellEvidence('codex', sourceTamper.runnerTemp), /source inventory/u);

  const executableTamper = codexEvidence();
  writeFileSync(executableTamper.executable, 'foreign Codex shim');
  assert.throws(() => verifyWindowsAgentCellEvidence('codex', executableTamper.runnerTemp), /complete installed tree/u);

  const dependencyTamper = codexEvidence();
  writeFileSync(dependencyTamper.dependency, 'export default 2;\n');
  assert.throws(() => verifyWindowsAgentCellEvidence('codex', dependencyTamper.runnerTemp), /complete installed tree/u);
});

test('rejects a marker executable that escapes the isolated installation root', () => {
  const evidence = codexEvidence();
  const marker = join(evidence.prefix, 'agent-cell.json');
  const foreignExecutable = join(evidence.runnerTemp, 'codex.cmd');
  writeFileSync(foreignExecutable, 'foreign Codex shim');
  const descriptor = JSON.parse(readFileSync(marker, 'utf8'));
  writeFileSync(marker, `${JSON.stringify({ ...descriptor, executable: foreignExecutable })}\n`);
  assert.throws(() => verifyWindowsAgentCellEvidence('codex', evidence.runnerTemp), /pinned regular file/u);
});
