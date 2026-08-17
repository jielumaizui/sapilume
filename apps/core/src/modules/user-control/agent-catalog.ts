import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import {
  agentTypeId,
  type AgentTypeId,
} from './user-control-contract.js';
import {
  SupportedAgentDescriptorSchema,
  type AgentCapabilityEvidence,
  type AgentEvidenceGrade,
  type AgentEvidenceLimitation,
  type AgentNativeSurface,
  type AgentPlatform,
  type AgentSurfaceDescriptor,
  type AgentSurfaceId,
  type SupportedAgentCatalog,
  type SupportedAgentDescriptor,
} from './agent-catalog-contract.js';

export * from './agent-catalog-contract.js';

function evidenceIdentity(evidence: AgentCapabilityEvidence): string {
  return JSON.stringify([
    evidence.productVersionRange.minimumInclusive,
    evidence.productVersionRange.maximumInclusive,
    evidence.platform.os,
    evidence.platform.arch,
    evidence.platform.environment,
    evidence.contractVersion,
    evidence.evidenceGrade,
  ]);
}

export function createSupportedAgentCatalog(
  input: readonly unknown[],
): SupportedAgentCatalog {
  const descriptors = SupportedAgentDescriptorSchema.array().min(1).readonly().parse(input);
  const byType = new Map<AgentTypeId, SupportedAgentDescriptor>();
  for (const descriptor of descriptors) {
    if (byType.has(descriptor.agentType)) {
      throw new Error(`SUPPORTED_AGENT_DUPLICATE: ${descriptor.agentType}`);
    }
    const surfaceIds = new Set<AgentSurfaceId>();
    for (const surfaceDescriptor of descriptor.surfaces) {
      if (surfaceIds.has(surfaceDescriptor.surfaceId)) {
        throw new Error(
          `SUPPORTED_AGENT_SURFACE_DUPLICATE: ${descriptor.agentType}/${surfaceDescriptor.surfaceId}`,
        );
      }
      surfaceIds.add(surfaceDescriptor.surfaceId);
      const evidence = new Set<string>();
      for (const capability of surfaceDescriptor.evidence) {
        const identity = evidenceIdentity(capability);
        if (evidence.has(identity)) {
          throw new Error(
            `SUPPORTED_AGENT_EVIDENCE_DUPLICATE: ${descriptor.agentType}/${surfaceDescriptor.surfaceId}`,
          );
        }
        evidence.add(identity);
      }
    }
    byType.set(descriptor.agentType, descriptor);
  }
  return {
    list: () => descriptors,
    descriptor: (agentType) => byType.get(agentType) ?? null,
  };
}

const MACOS: readonly AgentPlatform[] = [
  { os: 'MACOS', arch: 'ARM64', environment: 'NATIVE' },
  { os: 'MACOS', arch: 'X64', environment: 'NATIVE' },
];
const WINDOWS: readonly AgentPlatform[] = [
  { os: 'WINDOWS', arch: 'X64', environment: 'NATIVE' },
  { os: 'WINDOWS', arch: 'ARM64', environment: 'NATIVE' },
];
const LINUX: readonly AgentPlatform[] = [
  { os: 'LINUX', arch: 'X64', environment: 'NATIVE' },
  { os: 'LINUX', arch: 'ARM64', environment: 'NATIVE' },
];
const WINDOWS_WSL: readonly AgentPlatform[] = [
  { os: 'WINDOWS', arch: 'X64', environment: 'WSL' },
  { os: 'WINDOWS', arch: 'ARM64', environment: 'WSL' },
];

function exactEvidence(
  productVersion: string,
  evidenceGrade: AgentEvidenceGrade,
  platforms: readonly AgentPlatform[],
  limitations: readonly AgentEvidenceLimitation[] = [],
  contractVersion: string | null = null,
): AgentCapabilityEvidence[] {
  return platforms.map((platform) => ({
    productVersionRange: {
      minimumInclusive: productVersion,
      maximumInclusive: productVersion,
    },
    platform,
    contractVersion,
    evidenceGrade,
    limitations,
  }));
}

function surface(
  surfaceId: AgentSurfaceId,
  kind: AgentNativeSurface,
  evidence: readonly AgentCapabilityEvidence[],
): AgentSurfaceDescriptor {
  return { surfaceId, kind, evidence };
}

export const CODEX_AGENT_TYPE = agentTypeId('codex');
export const CLAUDE_CODE_AGENT_TYPE = agentTypeId('claude-code');
export const HERMES_AGENT_TYPE = agentTypeId('hermes');
export const OPENCODE_AGENT_TYPE = agentTypeId('opencode');
export const CLINE_AGENT_TYPE = agentTypeId('cline');
export const OPENCLAW_AGENT_TYPE = agentTypeId('openclaw');

export const SUPPORTED_AGENT_CATALOG = createSupportedAgentCatalog([
  {
    agentType: CLAUDE_CODE_AGENT_TYPE,
    displayName: 'Claude Code',
    surfaces: [surface('tui', 'TUI', [
      ...exactEvidence('2.1.231', 'IMPLEMENTED_VERIFICATION_PENDING', MACOS, [
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('2.1.231', 'IMPLEMENTED_VERIFICATION_PENDING', WINDOWS, [
        'WINDOWS_REAL_VALIDATION_PENDING',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
    ])],
  },
  {
    agentType: CODEX_AGENT_TYPE,
    displayName: 'Codex',
    surfaces: [surface('tui', 'TUI', [
      ...exactEvidence('0.147.0', 'IMPLEMENTED_VERIFICATION_PENDING', MACOS, [
        'HISTORY_VERSION_PINNED',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('0.147.0', 'IMPLEMENTED_VERIFICATION_PENDING', WINDOWS, [
        'HISTORY_VERSION_PINNED',
        'WINDOWS_REAL_VALIDATION_PENDING',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('0.147.0', 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED', LINUX, [
        'HISTORY_VERSION_PINNED',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
    ])],
  },
  {
    agentType: OPENCLAW_AGENT_TYPE,
    displayName: 'OpenClaw',
    surfaces: [surface('im-gateway', 'IM_GATEWAY', [
      ...exactEvidence('2026.7.1-2', 'IMPLEMENTED_VERIFICATION_PENDING', [MACOS[0]!], [
        'USER_NOTICE_MODEL_MEDIATED',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('2026.7.1-2', 'IMPLEMENTED_VERIFICATION_PENDING', [
        MACOS[1]!,
      ], [
        'USER_NOTICE_MODEL_MEDIATED',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('2026.7.1-2', 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED', WINDOWS, [
        'USER_NOTICE_MODEL_MEDIATED',
        'WINDOWS_REAL_VALIDATION_PENDING',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
    ])],
  },
  {
    agentType: HERMES_AGENT_TYPE,
    displayName: 'Hermes',
    surfaces: [surface('tui', 'TUI', [
      ...exactEvidence('0.20.0', 'NATIVE_TUI_CONTEXT_AND_HOST_NOTICE_VERIFIED', [MACOS[0]!], [], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('0.20.0', 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED', [MACOS[1]!], [
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('0.20.0', 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED', WINDOWS, [
        'WINDOWS_EARLY_BETA',
        'WINDOWS_REAL_VALIDATION_PENDING',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
    ])],
  },
  {
    agentType: agentTypeId('kimi-code'),
    displayName: 'Kimi Code',
    surfaces: [surface('tui', 'TUI', [
      ...exactEvidence('0.36.0', 'UPSTREAM_SURFACE_BLOCKED', MACOS, [
        'NATIVE_TURN_IDENTITY_UNAVAILABLE',
      ]),
      ...exactEvidence('0.36.0', 'UPSTREAM_SURFACE_BLOCKED', WINDOWS, [
        'NATIVE_TURN_IDENTITY_UNAVAILABLE',
        'WINDOWS_REQUIRES_GIT_BASH',
        'WINDOWS_REAL_VALIDATION_PENDING',
      ]),
    ])],
  },
  {
    agentType: OPENCODE_AGENT_TYPE,
    displayName: 'OpenCode',
    surfaces: [surface('tui', 'TUI', [
      ...exactEvidence('1.18.18', 'NATIVE_TUI_CONTEXT_AND_HOST_NOTICE_VERIFIED', [MACOS[0]!], [], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('1.18.18', 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED', [
        MACOS[1]!,
        ...LINUX,
      ], [
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('1.18.18', 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED', [
        ...WINDOWS,
        ...WINDOWS_WSL,
      ], [
        'WSL_OPTION_AVAILABLE',
        'WINDOWS_REAL_VALIDATION_PENDING',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
    ])],
  },
  {
    agentType: CLINE_AGENT_TYPE,
    displayName: 'Cline',
    surfaces: [surface('tui', 'TUI', [
      ...exactEvidence('3.0.55', 'IMPLEMENTED_VERIFICATION_PENDING', [MACOS[0]!], [
        'USER_NOTICE_MODEL_MEDIATED',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('3.0.55', 'IMPLEMENTED_VERIFICATION_PENDING', [
        MACOS[1]!,
        ...LINUX,
      ], [
        'USER_NOTICE_MODEL_MEDIATED',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
      ...exactEvidence('3.0.55', 'IMPLEMENTED_VERIFICATION_PENDING', WINDOWS, [
        'USER_NOTICE_MODEL_MEDIATED',
        'WINDOWS_REAL_VALIDATION_PENDING',
      ], String(AGENT_CONNECTOR_CONTRACT_VERSION)),
    ])],
  },
  {
    agentType: agentTypeId('antigravity-ide'),
    displayName: 'Antigravity IDE',
    surfaces: [surface('ide', 'IDE', [
      ...exactEvidence('2.1.1', 'UPSTREAM_SURFACE_BLOCKED', [
        ...MACOS,
        ...WINDOWS,
        ...LINUX,
      ], [
        'UPSTREAM_RUNTIME_BLOCKED',
      ]),
    ])],
  },
  {
    agentType: agentTypeId('qwen-code'),
    displayName: 'Qwen Code',
    surfaces: [surface('tui', 'TUI', [
      ...exactEvidence('0.21.11', 'NATIVE_TUI_CONTEXT_VERIFIED', [MACOS[0]!], [
        'FULL_ADAPTER_PENDING',
        'SESSION_LIFECYCLE_PARTIAL',
      ]),
      ...exactEvidence('0.21.11', 'UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED', [
        MACOS[1]!,
        ...WINDOWS,
      ], [
        'FULL_ADAPTER_PENDING',
        'SESSION_LIFECYCLE_PARTIAL',
        'WINDOWS_REAL_VALIDATION_PENDING',
      ]),
    ])],
  },
]);
