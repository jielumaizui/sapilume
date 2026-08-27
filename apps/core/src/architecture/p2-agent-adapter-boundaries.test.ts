import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** relative() uses the host separator; expectations are POSIX-anchored. Identity on POSIX hosts. */
const toPosixPath = (path: string): string => path.split(sep).join('/');

const coreRoot = fileURLToPath(new URL('../', import.meta.url));
const gatewayRoot = join(coreRoot, 'gateway', 'local-agent-gateway');
const loopbackRoot = join(coreRoot, 'adapters', 'loopback-http');
const agentAdapterRoots = ['codex', 'claude-code', 'opencode', 'hermes', 'cline', 'openclaw'].map((name) => join(coreRoot, 'adapters', name));
const AGENT_TYPE_LITERAL = '(?:codex|claude-code|opencode|hermes|cline|openclaw)';
const AGENT_TYPE_SELECTION = new RegExp(`(?:agentType\\s*={2,3}|case)\\s*['"]${AGENT_TYPE_LITERAL}['"]`, 'u');
const AGENT_PRODUCT_LANGUAGE = /\b(?:codex|claude(?:[ -]code)?|opencode|hermes|cline|openclaw)\b/iu;
const SHARED_OWNER_VIOLATION = new RegExp(
  [
    '@sapilume/contracts/connector-contract',
    '(?:CODEX|CLAUDE_CODE)_AGENT_TYPE',
    '(?:codex|claudeCode)InstallationId',
    '(?:class|interface|type)\\s+(?:Codex|Claude|Connector(?:Ingress|Exchange))',
  ].join('|'),
  'u',
);

function productionFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('shared local Agent gateway boundary', () => {
  it('uses the canonical catalog descriptor schema for the browser directory contract', () => {
    const contract = readFileSync(join(gatewayRoot, 'agent-connection-contract.ts'), 'utf8');

    expect(contract).toMatch(/import \{[^}]*AgentAdapterIdentitySchema[^}]*SupportedAgentDescriptorSchema[^}]*\}/su);
    expect(contract).toContain("from '../../modules/user-control/agent-catalog-contract.js';");
    expect(contract).toMatch(/AgentListEntrySchema\s*=\s*SupportedAgentDescriptorSchema\.unwrap\(\)\s*\.extend/su);
    expect(contract).toContain('openGapCount: z.number().int().nonnegative()');
    expect(contract).not.toContain('gapIssueObjectKeys');
    expect(contract).not.toMatch(/AgentListDescriptorSchema|agentType:\s*AgentTypeIdSchema/);
  });

  it('keeps shared vNext and Codex-only extension wires behind explicit loopback seams', () => {
    const violations = productionFiles(gatewayRoot).flatMap((path) => {
      const source = readFileSync(path, 'utf8');
      return basename(path).startsWith('codex-') || SHARED_OWNER_VIOLATION.test(source) ? [relative(coreRoot, path)] : [];
    });
    expect(violations).toEqual([]);

    const loopbackCodexReferences = productionFiles(loopbackRoot).flatMap((path) =>
      /Codex|codex|Claude|claude|\bCONNECTOR_CONTRACT_VERSION\b|@sapilume\/contracts\/connector-contract/u.test(readFileSync(path, 'utf8'))
        ? [toPosixPath(relative(coreRoot, path))]
        : [],
    );
    expect(loopbackCodexReferences).toEqual(['adapters/loopback-http/server-dependencies.ts', 'adapters/loopback-http/server.ts']);
    const server = readFileSync(join(loopbackRoot, 'server.ts'), 'utf8');
    expect(server).toContain("import { registerAgentConnectorRoutes } from './agent-connector-routes.js';");
    expect(server).toContain("import { registerCodexExtensionRoutes } from '../codex/codex-extension-routes.js';");
    expect(server).toContain('registerAgentConnectorRoutes({');
    expect(server).toContain('registerCodexExtensionRoutes({');
    expect(server).not.toMatch(/v13|internal\/v1/u);
    expect(server).not.toMatch(/@sapilume\/contracts\/connector-contract|codexInstallationId|CONNECTOR_CONTRACT_VERSION/u);
    const dependencies = readFileSync(join(loopbackRoot, 'server-dependencies.ts'), 'utf8');
    expect(dependencies).toMatch(/import type \{ CodexAgentAdapter \} from '\.\.\/codex\/codex-agent-adapter\.js';/u);
    expect(dependencies).not.toMatch(/@sapilume\/contracts\/connector-contract|codexInstallationId|CONNECTOR_CONTRACT_VERSION/u);
  });

  it('has no shared Core branch that selects behavior from a first-round Agent literal', () => {
    const violations = productionFiles(coreRoot).flatMap((path) => {
      if (agentAdapterRoots.some((root) => path.startsWith(root)) || path.endsWith(join('user-control', 'agent-catalog.ts'))) {
        return [];
      }
      const source = readFileSync(path, 'utf8');
      return AGENT_TYPE_SELECTION.test(source) ? [relative(coreRoot, path)] : [];
    });

    expect(violations).toEqual([]);
  });

  it('keeps Agent-specific product language out of shared domain behavior', () => {
    const sharedDomainFiles = [...productionFiles(join(coreRoot, 'application')), ...productionFiles(join(coreRoot, 'modules'))];
    const violations = sharedDomainFiles.flatMap((path) => {
      if (path.endsWith(join('user-control', 'agent-catalog.ts'))) return [];
      return AGENT_PRODUCT_LANGUAGE.test(readFileSync(path, 'utf8')) ? [relative(coreRoot, path)] : [];
    });

    expect(violations).toEqual([]);
  });

  it('does not retain any replaced Codex owner path or compatibility entry', () => {
    const retired = [
      'gateway/local-agent-gateway/codex-plugin-identity.ts',
      'gateway/local-agent-gateway/connector-ingress.ts',
      'gateway/local-agent-gateway/context-exchange-coordinator.ts',
      'adapters/loopback-http/connector-routes.ts',
      'composition/session-end-observation.ts',
      'support/session-end-watcher.ts',
      'support/gap-projection.ts',
      'platform/macos-codex-plugin-probe.ts',
      'platform/macos-codex-probe.ts',
      'platform/macos-process-identity.ts',
      'adapters/codex/platform/macos-codex-probe.ts',
    ].filter((path) => existsSync(join(coreRoot, path)));

    expect(retired).toEqual([]);
  });

  it('projects the canonical catalog descriptor without a second field owner', () => {
    // Normalize CRLF on the read side only; the assertions below keep their exact LF semantics.
    const service = readFileSync(join(gatewayRoot, 'agent-catalog-service.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(service).toContain('return { ...descriptor, provider: null };');
    expect(service).toContain('...descriptor,\n        provider: {');
    expect(service).not.toMatch(/evidenceGrade:\s*descriptor|surfaces:\s*descriptor\.surfaces\.map/u);
  });
});
