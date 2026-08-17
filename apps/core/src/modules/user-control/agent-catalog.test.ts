import { describe, expect, it } from 'vitest';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import {
  AgentTypeIdSchema,
  agentTypeId,
} from './user-control-contract.js';
import {
  SUPPORTED_AGENT_CATALOG,
  createSupportedAgentCatalog,
} from './agent-catalog.js';
import {
  AgentProviderRegistry,
  type AgentProvider,
} from '../../gateway/local-agent-gateway/agent-provider-registry.js';

const EXPECTED_AGENT_TYPES = [
  'claude-code',
  'codex',
  'openclaw',
  'hermes',
  'kimi-code',
  'opencode',
  'cline',
  'antigravity-ide',
  'qwen-code',
] as const;

function provider(
  id: string,
  surfaceId = 'tui',
  contractVersion = id === 'codex' ? String(AGENT_CONNECTOR_CONTRACT_VERSION) : 'test-v1',
): AgentProvider {
  const observation = {
    usable: false,
    installationId: null,
    installationIdError: null,
    definitionDigest: null,
    integration: null,
    connection: () => ({
      state: 'WAITING_FOR_AGENT' as const,
      reason: null,
      surfaces: [],
      integration: null,
    }),
  };
  return {
    descriptor: () => ({
      agentType: agentTypeId(id),
      surfaceId,
      contractVersion,
      gapIssueObjectKeys: [],
    }),
    rebindAgent: async () => {},
    observe: async () => observation,
    commitObservation: () => {},
    currentObservation: () => observation,
    connectorPort: () => {
      throw new Error('catalog fixture does not expose a connector port');
    },
  };
}

describe('open AgentTypeId and build-time catalog', () => {
  it('keeps the type vocabulary open while the supported catalog stays exactly allowlisted', () => {
    expect(AgentTypeIdSchema.parse('future-agent')).toBe('future-agent');
    expect(SUPPORTED_AGENT_CATALOG.list().map((entry) => entry.agentType)).toEqual(
      EXPECTED_AGENT_TYPES,
    );
    expect(SUPPORTED_AGENT_CATALOG.descriptor(agentTypeId('future-agent'))).toBeNull();
  });

  it('describes every active first-round surface without claiming unimplemented capabilities', () => {
    for (const descriptor of SUPPORTED_AGENT_CATALOG.list()) {
      expect(descriptor.surfaces.length).toBeGreaterThan(0);
      for (const surface of descriptor.surfaces) {
        expect(surface.evidence.length).toBeGreaterThan(0);
        for (const evidence of surface.evidence) {
          expect(evidence.productVersionRange.minimumInclusive).toBeTruthy();
          expect(evidence.productVersionRange.maximumInclusive).toBeTruthy();
          expect(evidence.platform.os).toMatch(/^(MACOS|WINDOWS|LINUX)$/u);
          expect(evidence.platform.arch).toMatch(/^(X64|ARM64)$/u);
          expect(evidence.evidenceGrade).not.toBe('NATIVE_FULL_VERIFIED');
        }
      }
    }
  });

  it('pins the current product, surface and version denominator exactly', () => {
    expect(SUPPORTED_AGENT_CATALOG.list().map((descriptor) => [
      descriptor.agentType,
      descriptor.displayName,
      descriptor.surfaces.map((surface) => [
        surface.surfaceId,
        surface.kind,
        [...new Set(surface.evidence.flatMap((entry) => [
          entry.productVersionRange.minimumInclusive,
          entry.productVersionRange.maximumInclusive,
        ]))],
      ]),
    ])).toEqual([
      ['claude-code', 'Claude Code', [['tui', 'TUI', ['2.1.231']]]],
      ['codex', 'Codex', [['tui', 'TUI', ['0.147.0']]]],
      ['openclaw', 'OpenClaw', [['im-gateway', 'IM_GATEWAY', ['2026.7.1-2']]]],
      ['hermes', 'Hermes', [['tui', 'TUI', ['0.20.0']]]],
      ['kimi-code', 'Kimi Code', [['tui', 'TUI', ['0.36.0']]]],
      ['opencode', 'OpenCode', [['tui', 'TUI', ['1.18.18']]]],
      ['cline', 'Cline', [['tui', 'TUI', ['3.0.55']]]],
      ['antigravity-ide', 'Antigravity IDE', [['ide', 'IDE', ['2.1.1']]]],
      ['qwen-code', 'Qwen Code', [['tui', 'TUI', ['0.21.11']]]],
    ]);
  });

  it('preserves the version-bound platform limitations instead of flattening Agent status', () => {
    const catalog = new Map<
      string,
      ReturnType<typeof SUPPORTED_AGENT_CATALOG.list>[number]
    >(
      SUPPORTED_AGENT_CATALOG.list().map((descriptor) => [descriptor.agentType, descriptor]),
    );
    const evidence = (
      agentType: string,
      os: 'MACOS' | 'WINDOWS' | 'LINUX',
      environment: 'NATIVE' | 'WSL' = 'NATIVE',
    ) => catalog.get(agentType)!.surfaces.flatMap((surface) => surface.evidence)
      .filter((entry) => entry.platform.os === os && entry.platform.environment === environment);

    expect(evidence('codex', 'LINUX').every((entry) =>
      entry.evidenceGrade === 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED')).toBe(true);
    expect(catalog.get('codex')!.surfaces.flatMap(({ evidence: entries }) => entries)
      .every(({ contractVersion }) => contractVersion === String(AGENT_CONNECTOR_CONTRACT_VERSION)))
      .toBe(true);
    expect(evidence('openclaw', 'MACOS').every((entry) =>
      entry.evidenceGrade === 'IMPLEMENTED_VERIFICATION_PENDING' &&
      entry.limitations.includes('USER_NOTICE_MODEL_MEDIATED') &&
      entry.contractVersion === String(AGENT_CONNECTOR_CONTRACT_VERSION))).toBe(true);
    expect(evidence('hermes', 'WINDOWS').every((entry) =>
      entry.limitations.includes('WINDOWS_EARLY_BETA'))).toBe(true);
    expect(evidence('kimi-code', 'MACOS').every((entry) =>
      entry.evidenceGrade === 'UPSTREAM_SURFACE_BLOCKED' &&
      entry.limitations.includes('NATIVE_TURN_IDENTITY_UNAVAILABLE'))).toBe(true);
    expect(evidence('kimi-code', 'WINDOWS').every((entry) =>
      entry.evidenceGrade === 'UPSTREAM_SURFACE_BLOCKED' &&
      entry.limitations.includes('NATIVE_TURN_IDENTITY_UNAVAILABLE') &&
      entry.limitations.includes('WINDOWS_REQUIRES_GIT_BASH'))).toBe(true);
    expect(evidence('opencode', 'WINDOWS', 'WSL').every((entry) =>
      entry.limitations.includes('WSL_OPTION_AVAILABLE'))).toBe(true);
    expect(evidence('cline', 'MACOS').every((entry) =>
      entry.evidenceGrade === 'IMPLEMENTED_VERIFICATION_PENDING' &&
      entry.limitations.includes('USER_NOTICE_MODEL_MEDIATED'))).toBe(true);
    expect(evidence('cline', 'WINDOWS').every((entry) =>
      entry.evidenceGrade === 'IMPLEMENTED_VERIFICATION_PENDING' &&
      entry.limitations.includes('USER_NOTICE_MODEL_MEDIATED') &&
      entry.limitations.includes('WINDOWS_REAL_VALIDATION_PENDING'))).toBe(true);
    expect(evidence('antigravity-ide', 'WINDOWS').every((entry) =>
      entry.evidenceGrade === 'UPSTREAM_SURFACE_BLOCKED' &&
      entry.limitations.includes('UPSTREAM_RUNTIME_BLOCKED'))).toBe(true);
    expect(evidence('qwen-code', 'WINDOWS').every((entry) =>
      entry.limitations.includes('SESSION_LIFECYCLE_PARTIAL') &&
      entry.limitations.includes('WINDOWS_REAL_VALIDATION_PENDING'))).toBe(true);
  });

  it('registers only real providers, rejects unknown/duplicate providers, and accepts a future provider without changing registry code', () => {
    const codex = provider('codex');
    const registry = new AgentProviderRegistry([codex]);
    expect(registry.resolve(agentTypeId('codex'))?.provider).toBe(codex);
    expect(() => new AgentProviderRegistry([provider('future-agent')])).toThrow(
      'AGENT_PROVIDER_NOT_IN_CATALOG',
    );
    expect(() => new AgentProviderRegistry([codex, codex])).toThrow(
      'AGENT_PROVIDER_DUPLICATE',
    );
    expect(() => new AgentProviderRegistry([provider('codex', 'ide')])).toThrow(
      'AGENT_PROVIDER_SURFACE_NOT_IN_CATALOG',
    );
    expect(() => new AgentProviderRegistry([provider('codex', 'tui', 'future-v1')])).toThrow(
      'AGENT_PROVIDER_CONTRACT_NOT_EVIDENCED',
    );

    const futureBase = SUPPORTED_AGENT_CATALOG.list()[0]!;
    const futureCatalog = createSupportedAgentCatalog([
      ...SUPPORTED_AGENT_CATALOG.list(),
      {
        ...futureBase,
        agentType: agentTypeId('future-agent'),
        displayName: 'Future Agent',
        surfaces: futureBase.surfaces.map((surface) => ({
          ...surface,
          evidence: surface.evidence.map((entry) => ({
            ...entry,
            contractVersion: 'test-v1',
          })),
        })),
      },
    ]);
    expect(new AgentProviderRegistry([provider('future-agent')], futureCatalog).entries())
      .toHaveLength(1);
  });

  it('rejects providers for catalog entries without an evidenced adapter contract', () => {
    expect(() => new AgentProviderRegistry([provider('kimi-code')])).toThrow(
      'AGENT_PROVIDER_CONTRACT_NOT_EVIDENCED',
    );
    expect(() => new AgentProviderRegistry([provider('antigravity-ide', 'ide')])).toThrow(
      'AGENT_PROVIDER_CONTRACT_NOT_EVIDENCED',
    );
    expect(() => new AgentProviderRegistry([provider('qwen-code')])).toThrow(
      'AGENT_PROVIDER_CONTRACT_NOT_EVIDENCED',
    );
  });

  it('rejects malformed and duplicate descriptors at the one catalog owner', () => {
    expect(() => createSupportedAgentCatalog([
      ...SUPPORTED_AGENT_CATALOG.list(),
      SUPPORTED_AGENT_CATALOG.list()[0],
    ])).toThrow('SUPPORTED_AGENT_DUPLICATE');
    expect(() => createSupportedAgentCatalog([{
      agentType: 'future-agent',
      displayName: 'Future Agent',
      surfaces: [{ surfaceId: 'tui', kind: 'TUI', evidence: [] }],
    }])).toThrow();
  });

  it('rejects duplicate surfaces and duplicate version-bound evidence tuples', () => {
    const base = SUPPORTED_AGENT_CATALOG.list()[0]!;
    expect(() => createSupportedAgentCatalog([{
      ...base,
      surfaces: [base.surfaces[0], base.surfaces[0]],
    }])).toThrow('SUPPORTED_AGENT_SURFACE_DUPLICATE');
    const surface = base.surfaces[0]!;
    expect(() => createSupportedAgentCatalog([{
      ...base,
      surfaces: [{ ...surface, evidence: [surface.evidence[0], surface.evidence[0]] }],
    }])).toThrow('SUPPORTED_AGENT_EVIDENCE_DUPLICATE');
  });
});
