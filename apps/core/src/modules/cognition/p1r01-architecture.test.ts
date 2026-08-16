import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const coreRoot = resolve(import.meta.dirname, '../../..');
const repoRoot = resolve(coreRoot, '../..');

function read(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8');
}

describe('P1R-01 architecture boundary', () => {
  it('composes cognition orchestration without production inheritance', () => {
    const productionFiles = [
      'apps/core/src/modules/cognition/cognition.ts',
      'apps/core/src/modules/cognition/cognition-automatic-worker.ts',
      'apps/core/src/modules/cognition/cognition-admission-policy.ts',
      'apps/core/src/modules/cognition/cognition-direct-command-coordinator.ts',
      'apps/core/src/modules/cognition/cognition-explicit-coordinator.ts',
    ];
    const inheritance = productionFiles.flatMap((file) =>
      [...read(file).matchAll(/\bclass\s+\w+\s+extends\s+\w+/g)].map((match) => ({
        file,
        edge: match[0],
      })),
    );

    expect(inheritance).toEqual([]);
    for (const removed of [
      'cognition-automatic-coverage.ts',
      'cognition-admission-orchestrator.ts',
      'cognition-direct-command-pipeline.ts',
      'cognition-explicit-pipeline.ts',
      'cognition-scope-contract.ts',
    ]) {
      expect(
        existsSync(resolve(repoRoot, 'apps/core/src/modules/cognition', removed)),
        removed,
      ).toBe(false);
    }
  });

  it('keeps generic configuration storage out of SourceEvidence', () => {
    const sourceContract = read(
      'apps/core/src/modules/source-evidence/source-evidence-contract.ts',
    );
    const sourceOwner = read('apps/core/src/modules/source-evidence/source-evidence.ts');
    const production = [
      'apps/core/src/modules/cognition/cognition-configuration.ts',
      'apps/core/src/modules/cognition/distillation-configuration.ts',
      'apps/core/src/modules/cognition/cognition-model-port.ts',
      'apps/core/src/modules/context/context-configuration.ts',
      'apps/core/src/adapters/sqlite/configuration-repository.ts',
      'apps/core/src/application/configuration-catalog.ts',
    ];

    expect(sourceContract).not.toMatch(/interface ConfigurationStore/);
    expect(sourceContract).not.toMatch(/class ConfigurationRevisionConflict/);
    expect(sourceOwner).not.toMatch(/export (?:type )?\{[^}]*Configuration(?:Store|Value)/);
    for (const file of production) {
      expect(read(file), file).not.toMatch(
        /import[\s\S]*?Configuration(?:Store|RevisionConflict|ValueInvalid)[\s\S]*?from ['"][^'"]*source-evidence[^'"]*['"]/,
      );
    }
  });

  it('has one explicit-command semantic refinement owner', () => {
    const owner = read('packages/contracts/src/cognition-command-contract.ts');
    const connector = read('packages/contracts/src/codex-connector-extension-contract.ts');
    const mcp = read('apps/codex-connector/src/mcp-main.ts');
    const domain = read('apps/core/src/modules/cognition/cognition-contract.ts');
    const browserContract = read(
      'apps/core/src/adapters/loopback-http/contracts/workshop.ts',
    );

    expect(owner).toContain('refineCognitionCommandIntent');
    expect(connector).toContain('refineCognitionCommandIntent(');
    expect(mcp).toContain('inputSchema: CognitionCommandToolInputSchema');
    expect(mcp).toContain('refineCognitionCommandIntent(');
    expect(mcp).not.toContain("z.enum(['REMEMBER'");
    expect(domain).toContain('.superRefine(refineCognitionSubmitRequest)');
    const browserCommand = browserContract.slice(
      browserContract.indexOf('export const BrowserCognitionCommandRequestSchema'),
      browserContract.indexOf('export type BrowserCognitionCommandRequest'),
    );
    expect(browserCommand).toContain('refineCognitionCommandIntent(');
    expect(browserCommand).not.toContain("command.operation === 'CHANGE_SCOPE'");
  });
});
