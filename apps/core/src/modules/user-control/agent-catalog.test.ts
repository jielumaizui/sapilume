import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { describe, expect, it } from 'vitest';
import { type AgentProvider, AgentProviderRegistry } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import { createSupportedAgentCatalog, SUPPORTED_AGENT_CATALOG } from './agent-catalog.js';
import { AgentTypeIdSchema, agentTypeId } from './user-control-contract.js';

const CURRENT_SUPPORTED_AGENT_TYPES = [
  ...(process.platform === 'darwin' || process.platform === 'win32' ? ['workbuddy'] : []),
  'claude-code',
  'codex',
  'openclaw',
  'hermes',
  'opencode',
  'cline',
] as const;

function provider(id: string, surfaceId = 'tui', contractVersion = id === 'codex' ? String(AGENT_CONNECTOR_CONTRACT_VERSION) : 'test-v1'): AgentProvider {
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
      contextRefreshSurface: 'NONE',
      capabilityExecution: false,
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
  it('keeps the type vocabulary open while the current supported catalog is exact', () => {
    expect(AgentTypeIdSchema.parse('future-agent')).toBe('future-agent');
    expect(SUPPORTED_AGENT_CATALOG.list().map((entry) => entry.agentType)).toEqual(CURRENT_SUPPORTED_AGENT_TYPES);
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
    expect(
      SUPPORTED_AGENT_CATALOG.list().map((descriptor) => [
        descriptor.agentType,
        descriptor.displayName,
        descriptor.surfaces.map((surface) => [
          surface.surfaceId,
          surface.kind,
          [...new Set(surface.evidence.flatMap((entry) => [entry.productVersionRange.minimumInclusive, entry.productVersionRange.maximumInclusive]))],
        ]),
      ]),
    ).toEqual([
      ...(process.platform === 'darwin' || process.platform === 'win32' ? [['workbuddy', 'WorkBuddy', [['desktop', 'DESKTOP', ['5.9.3']]]]] : []),
      ['claude-code', 'Claude Code', [['tui', 'TUI', ['2.1.231']]]],
      ['codex', 'Codex', [['tui', 'TUI', ['0.147.0', '0.146.0']]]],
      ['openclaw', 'OpenClaw', [['im-gateway', 'IM_GATEWAY', process.platform === 'win32' ? ['2026.11.8', '2026.9.9'] : ['2026.9.9', '2026.11.8']]]],
      ['hermes', 'Hermes', [['tui', 'TUI', ['0.22.0']]]],
      ['opencode', 'OpenCode', [['tui', 'TUI', ['1.18.18']]]],
      ['cline', 'Cline', [['tui', 'TUI', ['3.0.61']]]],
    ]);
  });

  it('preserves the version-bound platform limitations instead of flattening Agent status', () => {
    const catalog = new Map<string, ReturnType<typeof SUPPORTED_AGENT_CATALOG.list>[number]>(
      SUPPORTED_AGENT_CATALOG.list().map((descriptor) => [descriptor.agentType, descriptor]),
    );
    const evidence = (agentType: string, os: 'MACOS' | 'WINDOWS' | 'LINUX', environment: 'NATIVE' | 'WSL' = 'NATIVE') =>
      catalog
        .get(agentType)!
        .surfaces.flatMap((surface) => surface.evidence)
        .filter((entry) => entry.platform.os === os && entry.platform.environment === environment);

    expect(evidence('codex', 'LINUX').every((entry) => entry.evidenceGrade === 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED')).toBe(true);
    expect([...evidence('codex', 'MACOS'), ...evidence('codex', 'LINUX')].every((entry) => entry.limitations.length === 0)).toBe(true);
    expect(
      evidence('codex', 'WINDOWS').every(
        (entry) =>
          entry.productVersionRange.minimumInclusive === '0.146.0' &&
          entry.productVersionRange.maximumInclusive === '0.146.0' &&
          entry.limitations.includes('WINDOWS_REAL_VALIDATION_PENDING'),
      ),
    ).toBe(true);
    expect(
      catalog
        .get('codex')!
        .surfaces.flatMap(({ evidence: entries }) => entries)
        .every(({ contractVersion }) => contractVersion === String(AGENT_CONNECTOR_CONTRACT_VERSION)),
    ).toBe(true);
    expect(
      evidence('openclaw', 'MACOS').every(
        (entry) =>
          entry.evidenceGrade === 'IMPLEMENTED_VERIFICATION_PENDING' &&
          entry.limitations.includes('USER_NOTICE_MODEL_MEDIATED') &&
          entry.contractVersion === String(AGENT_CONNECTOR_CONTRACT_VERSION),
      ),
    ).toBe(true);
    expect(
      evidence('openclaw', 'WINDOWS').every(
        (entry) =>
          entry.productVersionRange.minimumInclusive === '2026.11.8' &&
          entry.productVersionRange.maximumInclusive === '2026.11.8' &&
          entry.evidenceGrade !== 'NATIVE_FULL_VERIFIED',
      ),
    ).toBe(true);
    expect(evidence('hermes', 'WINDOWS').every((entry) => entry.limitations.includes('WINDOWS_EARLY_BETA'))).toBe(true);
    expect(evidence('opencode', 'WINDOWS', 'WSL').every((entry) => entry.limitations.includes('WSL_OPTION_AVAILABLE'))).toBe(true);
    expect(
      evidence('cline', 'MACOS').every(
        (entry) => entry.evidenceGrade === 'IMPLEMENTED_VERIFICATION_PENDING' && entry.limitations.includes('USER_NOTICE_MODEL_MEDIATED'),
      ),
    ).toBe(true);
    expect(
      evidence('cline', 'WINDOWS').every(
        (entry) =>
          entry.evidenceGrade === 'IMPLEMENTED_VERIFICATION_PENDING' &&
          entry.limitations.includes('USER_NOTICE_MODEL_MEDIATED') &&
          entry.limitations.includes('WINDOWS_REAL_VALIDATION_PENDING'),
      ),
    ).toBe(true);
  });

  it('registers only real providers, rejects unknown/duplicate providers, and accepts a future provider without changing registry code', () => {
    const codex = provider('codex');
    const registry = new AgentProviderRegistry([codex]);
    expect(registry.resolve(agentTypeId('codex'))?.provider).toBe(codex);
    expect(() => new AgentProviderRegistry([provider('future-agent')])).toThrow('AGENT_PROVIDER_NOT_IN_CATALOG');
    expect(() => new AgentProviderRegistry([codex, codex])).toThrow('AGENT_PROVIDER_DUPLICATE');
    expect(() => new AgentProviderRegistry([provider('codex', 'ide')])).toThrow('AGENT_PROVIDER_SURFACE_NOT_IN_CATALOG');
    expect(() => new AgentProviderRegistry([provider('codex', 'tui', 'future-v1')])).toThrow('AGENT_PROVIDER_CONTRACT_NOT_EVIDENCED');

    const futureBase = SUPPORTED_AGENT_CATALOG.descriptor(agentTypeId('claude-code'))!;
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
    expect(new AgentProviderRegistry([provider('future-agent')], futureCatalog).entries()).toHaveLength(1);
  });

  it('rejects malformed and duplicate descriptors at the one catalog owner', () => {
    expect(() => createSupportedAgentCatalog([...SUPPORTED_AGENT_CATALOG.list(), SUPPORTED_AGENT_CATALOG.list()[0]])).toThrow('SUPPORTED_AGENT_DUPLICATE');
    expect(() =>
      createSupportedAgentCatalog([
        {
          agentType: 'future-agent',
          displayName: 'Future Agent',
          surfaces: [{ surfaceId: 'tui', kind: 'TUI', evidence: [] }],
        },
      ]),
    ).toThrow();
  });

  it('rejects duplicate surfaces and duplicate version-bound evidence tuples', () => {
    const base = SUPPORTED_AGENT_CATALOG.list()[0]!;
    expect(() =>
      createSupportedAgentCatalog([
        {
          ...base,
          surfaces: [base.surfaces[0], base.surfaces[0]],
        },
      ]),
    ).toThrow('SUPPORTED_AGENT_SURFACE_DUPLICATE');
    const surface = base.surfaces[0]!;
    expect(() =>
      createSupportedAgentCatalog([
        {
          ...base,
          surfaces: [{ ...surface, evidence: [surface.evidence[0], surface.evidence[0]] }],
        },
      ]),
    ).toThrow('SUPPORTED_AGENT_EVIDENCE_DUPLICATE');
  });
});
