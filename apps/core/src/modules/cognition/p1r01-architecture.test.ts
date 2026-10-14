import { parseSource } from '../../../../../scripts/typescript-syntax.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript/unstable/ast';
import { describe, expect, it } from 'vitest';

const coreRoot = resolve(import.meta.dirname, '../../..');
const repoRoot = resolve(coreRoot, '../..');

function read(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8');
}

function inspectSyntax(source: string, inspect: (node: ts.Node) => void): void {
  const file = parseSource('architecture.ts', source).source;
  const visit = (node: ts.Node): void => {
    inspect(node);
    node.forEachChild(visit);
  };
  visit(file);
}

function classInheritance(source: string): string[] {
  const edges: string[] = [];
  inspectSyntax(source, (node) => {
    if (!ts.isClassDeclaration(node) && !ts.isClassExpression(node)) return;
    for (const clause of node.heritageClauses ?? []) {
      if (clause.token === ts.SyntaxKind.ExtendsKeyword) edges.push(clause.getText());
    }
  });
  return edges;
}

function sourceConfigurationImports(source: string): string[] {
  const bindings: string[] = [];
  inspectSyntax(source, (node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.includes('source-evidence')) return;
    const named = node.importClause?.namedBindings;
    if (named === undefined || !ts.isNamedImports(named)) return;
    for (const element of named.elements) {
      const name = (element.propertyName ?? element.name).text;
      if (['ConfigurationStore', 'ConfigurationRevisionConflict', 'ConfigurationValueInvalid'].includes(name)) bindings.push(name);
    }
  });
  return bindings;
}

describe('P1R-01 architecture boundary', () => {
  it('distinguishes actual inheritance and import sources from comments, strings and adjacent imports', () => {
    expect(
      classInheritance(`// class Ignored extends Base {}
      const text = 'class AlsoIgnored extends Base {}';
      class Plain implements Shape {}
    `),
    ).toEqual([]);
    expect(classInheritance('class Derived<T> extends Factory<T> {} const Hidden = class extends Base {};')).toEqual(['extends Factory<T>', 'extends Base']);
    expect(
      sourceConfigurationImports(`
      import type { ConfigurationStore } from './configuration-store.js';
      import { SourceEvidence } from './source-evidence.js';
      const text = "import { ConfigurationStore } from './source-evidence.js'";
    `),
    ).toEqual([]);
    expect(sourceConfigurationImports(`import type { ConfigurationStore as Store, ConfigurationValueInvalid } from './source-evidence-contract.js';`)).toEqual([
      'ConfigurationStore',
      'ConfigurationValueInvalid',
    ]);
  });

  it('composes cognition orchestration without production inheritance', () => {
    const productionFiles = [
      'apps/core/src/modules/cognition/cognition.ts',
      'apps/core/src/modules/cognition/cognition-automatic-worker.ts',
      'apps/core/src/modules/cognition/cognition-admission-policy.ts',
      'apps/core/src/modules/cognition/cognition-direct-command-coordinator.ts',
      'apps/core/src/modules/cognition/cognition-explicit-coordinator.ts',
    ];
    const inheritance = productionFiles.flatMap((file) => classInheritance(read(file)).map((edge) => ({ file, edge })));

    expect(inheritance).toEqual([]);
    for (const removed of [
      'cognition-automatic-coverage.ts',
      'cognition-admission-orchestrator.ts',
      'cognition-direct-command-pipeline.ts',
      'cognition-explicit-pipeline.ts',
      'cognition-scope-contract.ts',
    ]) {
      expect(existsSync(resolve(repoRoot, 'apps/core/src/modules/cognition', removed)), removed).toBe(false);
    }
  });

  it('keeps generic configuration storage out of SourceEvidence', () => {
    const sourceContract = read('apps/core/src/modules/source-evidence/source-evidence-contract.ts');
    const sourceOwner = read('apps/core/src/modules/source-evidence/source-evidence.ts');
    const production = [
      'apps/core/src/modules/cognition/cognition-configuration.ts',
      'apps/core/src/modules/cognition/distillation-configuration.ts',
      'apps/core/src/modules/cognition/cognition-model-port.ts',
      'apps/core/src/modules/context/context-configuration.ts',
      'apps/core/src/adapters/sqlite/configuration-repository.ts',
      'apps/core/src/application/configuration-catalog.ts',
    ];

    const misplacedDeclarations: string[] = [];
    inspectSyntax(sourceContract, (node) => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === 'ConfigurationStore') misplacedDeclarations.push(node.name.text);
      if (ts.isClassDeclaration(node) && node.name?.text === 'ConfigurationRevisionConflict') misplacedDeclarations.push(node.name.text);
    });
    expect(misplacedDeclarations).toEqual([]);
    const misplacedExports: string[] = [];
    inspectSyntax(sourceOwner, (node) => {
      if (!ts.isExportDeclaration(node) || node.exportClause === undefined || !ts.isNamedExports(node.exportClause)) return;
      for (const element of node.exportClause.elements) {
        const name = (element.propertyName ?? element.name).text;
        if (/^Configuration(?:Store|Value)/u.test(name)) misplacedExports.push(name);
      }
    });
    expect(misplacedExports).toEqual([]);
    for (const file of production) {
      expect(sourceConfigurationImports(read(file)), file).toEqual([]);
    }
  });

  it('has one explicit-command semantic refinement owner', () => {
    const owner = read('packages/contracts/src/cognition-command-contract.ts');
    const connector = read('packages/contracts/src/codex-connector-extension-contract.ts');
    const mcp = read('apps/codex-connector/src/mcp-main.ts');
    const domain = read('apps/core/src/modules/cognition/cognition-contract.ts');
    const browserContract = read('apps/core/src/adapters/loopback-http/contracts/workshop.ts');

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
