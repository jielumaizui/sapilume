import { describe, expect, it } from 'vitest';
import {
  inspectorDescriptorIdentity,
  parseInspectorDescriptor,
  removeInspectorDescriptor,
  resolveInspectorEntity,
  writeInspectorDescriptor,
} from '../../inspector/inspector-model';
import { providerAgentFixture } from '../../test-support/agent-fixture';
import { sessionFixture } from '../../test-support/session-fixture';

const session = sessionFixture();
session.agents = [
  providerAgentFixture({
    id: 'codex',
    displayName: 'Codex',
    registrationId: 'agent/one',
  }),
];
session.needsAttention = {
  issues: [
    {
      issueId: 'issue one',
      code: 'TEST_ISSUE',
      objectKey: 'test:one',
      detail: 'test issue',
      activeFromMs: 1,
      updatedAtMs: 1,
    },
  ],
  totalCount: 1,
  nextCursor: null,
};
session.diagnostics.recentActivity = [
  {
    entryId: 'activity?one',
    kind: 'test',
    summary: 'test activity',
    createdAtMs: 1,
  },
];

describe('Inspector query model', () => {
  it('round-trips only an opaque kind-specific id and preserves unrelated query state', () => {
    const initial = new URLSearchParams('keep=yes&agentId=stale&issueId=stale');
    const written = writeInspectorDescriptor(initial, { kind: 'agent', id: 'agent/one' });

    expect(written.toString()).toBe('keep=yes&inspect=agent&agentId=agent%2Fone');
    expect(parseInspectorDescriptor(written)).toEqual({ kind: 'agent', id: 'agent/one' });
    expect(removeInspectorDescriptor(written).toString()).toBe('keep=yes');
  });

  it('rejects incomplete and unknown descriptors', () => {
    expect(parseInspectorDescriptor(new URLSearchParams('inspect=agent'))).toBeNull();
    expect(parseInspectorDescriptor(new URLSearchParams('inspect=unknown&id=agent-1'))).toBeNull();
  });

  it('round-trips an exact source evidence focus and removes it with the inspector', () => {
    const written = writeInspectorDescriptor(new URLSearchParams('keep=yes'), {
      kind: 'source',
      id: 'source/one',
      evidenceSpanId: 'span one',
    });

    expect(parseInspectorDescriptor(written)).toEqual({
      kind: 'source',
      id: 'source/one',
      evidenceSpanId: 'span one',
    });
    expect(removeInspectorDescriptor(written).toString()).toBe('keep=yes');
  });

  it('uses the complete descriptor as a stable Inspector state lifetime', () => {
    const agent = { kind: 'agent', id: 'shared-id' } as const;
    const source = { kind: 'source', id: 'shared-id' } as const;
    const focusedSource = { ...source, evidenceSpanId: 'span-one' } as const;

    expect(inspectorDescriptorIdentity(agent)).toBe(inspectorDescriptorIdentity({ ...agent }));
    expect(inspectorDescriptorIdentity(agent)).not.toBe(inspectorDescriptorIdentity(source));
    expect(inspectorDescriptorIdentity(source)).not.toBe(inspectorDescriptorIdentity({ ...source, id: 'source-two' }));
    expect(inspectorDescriptorIdentity(source)).not.toBe(inspectorDescriptorIdentity(focusedSource));
    expect(inspectorDescriptorIdentity(focusedSource)).not.toBe(inspectorDescriptorIdentity({ ...focusedSource, evidenceSpanId: 'span-two' }));
  });

  it('resolves all three descriptor kinds from the current session instead of copied state', () => {
    expect(resolveInspectorEntity(session, { kind: 'agent', id: 'agent/one' })?.kind).toBe('agent');
    expect(resolveInspectorEntity(session, { kind: 'needs-attention', id: 'issue one' })?.kind).toBe('needs-attention');
    expect(resolveInspectorEntity(session, { kind: 'diagnostic-activity', id: 'activity?one' })?.kind).toBe('diagnostic-activity');
    expect(resolveInspectorEntity(session, { kind: 'agent', id: 'missing' })).toBeNull();
  });
});
