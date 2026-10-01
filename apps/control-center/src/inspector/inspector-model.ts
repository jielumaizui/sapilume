import type { ProviderAgentListEntry } from '@sapilume/core/agent-connection-contract';
import type { ControlCenterSession, NeedsAttentionIssue } from '@sapilume/core/control-center/system-contract';

/** Serializable, non-sensitive identity carried in browser history. */
export type InspectorDescriptor =
  | { readonly kind: 'agent'; readonly id: string }
  | { readonly kind: 'agent-run'; readonly id: string }
  | { readonly kind: 'needs-attention'; readonly id: string }
  | { readonly kind: 'diagnostic-activity'; readonly id: string }
  | { readonly kind: 'source'; readonly id: string; readonly evidenceSpanId?: string }
  | { readonly kind: 'cognition-operation'; readonly id: string }
  | { readonly kind: 'capability-execution'; readonly id: string }
  | { readonly kind: 'cognition'; readonly id: string };

type DiagnosticActivity = ControlCenterSession['diagnostics']['recentActivity'][number];

type InspectorEntity =
  | { readonly kind: 'agent'; readonly value: ProviderAgentListEntry }
  | { readonly kind: 'needs-attention'; readonly value: NeedsAttentionIssue }
  | { readonly kind: 'diagnostic-activity'; readonly value: DiagnosticActivity };

const ID_PARAMETER = {
  agent: 'agentId',
  'agent-run': 'runId',
  'needs-attention': 'issueId',
  'diagnostic-activity': 'activityId',
  source: 'sourceId',
  'cognition-operation': 'operationId',
  'capability-execution': 'executionId',
  cognition: 'cognitionId',
} as const;

const INSPECTOR_PARAMETERS = ['inspect', 'evidenceSpanId', ...Object.values(ID_PARAMETER)] as const;

export function parseInspectorDescriptor(search: URLSearchParams): InspectorDescriptor | null {
  const kind = search.get('inspect');
  if (kind === null || !Object.hasOwn(ID_PARAMETER, kind)) return null;
  const inspectorKind = kind as InspectorDescriptor['kind'];
  const id = search.get(ID_PARAMETER[inspectorKind]);
  if (id === null || id.length === 0) return null;
  if (kind === 'source') {
    const evidenceSpanId = search.get('evidenceSpanId');
    return evidenceSpanId === null || evidenceSpanId.length === 0 ? { kind, id } : { kind, id, evidenceSpanId };
  }
  return { kind: inspectorKind, id };
}

export function removeInspectorDescriptor(search: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(search);
  for (const parameter of INSPECTOR_PARAMETERS) {
    next.delete(parameter);
  }
  return next;
}

export function writeInspectorDescriptor(search: URLSearchParams, descriptor: InspectorDescriptor): URLSearchParams {
  const next = removeInspectorDescriptor(search);
  next.set('inspect', descriptor.kind);
  next.set(ID_PARAMETER[descriptor.kind], descriptor.id);
  if (descriptor.kind === 'source' && descriptor.evidenceSpanId !== undefined) {
    next.set('evidenceSpanId', descriptor.evidenceSpanId);
  }
  return next;
}

/** The exact identity boundary for all Inspector-local state and asynchronous work. */
export function inspectorDescriptorIdentity(descriptor: InspectorDescriptor): string {
  return writeInspectorDescriptor(new URLSearchParams(), descriptor).toString();
}

export function resolveInspectorEntity(
  session: Pick<ControlCenterSession, 'agents' | 'diagnostics' | 'needsAttention'>,
  descriptor: InspectorDescriptor,
): InspectorEntity | null {
  if (descriptor.kind === 'agent') {
    const value = session.agents.find((agent): agent is ProviderAgentListEntry => agent.provider?.agentRegistrationId === descriptor.id);
    return value === undefined ? null : { kind: descriptor.kind, value };
  }
  if (descriptor.kind === 'needs-attention') {
    const value = session.needsAttention.issues.find((issue) => issue.issueId === descriptor.id);
    return value === undefined ? null : { kind: descriptor.kind, value };
  }
  if (descriptor.kind !== 'diagnostic-activity') {
    return null;
  }
  const value = session.diagnostics.recentActivity.find((activity) => activity.entryId === descriptor.id);
  return value === undefined ? null : { kind: descriptor.kind, value };
}
