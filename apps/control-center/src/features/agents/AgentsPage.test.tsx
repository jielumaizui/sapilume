// @vitest-environment happy-dom

import type { AgentsCommandResponse, ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { dataUseScopeAllAny, exactDataUseScope } from '@sapilume/core/data-lifecycle-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogAgentFixture, providerAgentFixture } from '../../test-support/agent-fixture';
import { sessionFixture } from '../../test-support/session-fixture';
import AgentsPage from './AgentsPage';

const mocks = vi.hoisted(() => ({
  openInspector: vi.fn(),
  rebindAgent: vi.fn(),
  replaceAgents: vi.fn(),
  reprobeAgents: vi.fn(),
  setAgentConnectionPreference: vi.fn(),
}));

let currentSession: ControlCenterSession | null;

vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({ session: currentSession, replaceAgents: mocks.replaceAgents }),
}));
vi.mock('../../inspector/InspectorProvider', () => ({
  useInspector: () => ({ openInspector: mocks.openInspector }),
}));
vi.mock('../../api/user-control-client', () => ({
  userControlClient: {
    rebindAgent: mocks.rebindAgent,
    reprobeAgents: mocks.reprobeAgents,
    setAgentConnectionPreference: mocks.setAgentConnectionPreference,
  },
}));

const names = [
  ['claude-code', 'Claude Code', 'TUI'],
  ['codex', 'Codex', 'TUI'],
  ['openclaw', 'OpenClaw', 'IM_GATEWAY'],
  ['hermes', 'Hermes', 'TUI'],
  ['opencode', 'OpenCode', 'TUI'],
  ['cline', 'Cline', 'TUI'],
  ['workbuddy', 'WorkBuddy', 'DESKTOP'],
] as const;

function commandResponse(session: ControlCenterSession): AgentsCommandResponse {
  return {
    agents: session.agents,
    needsAttention: session.needsAttention,
    diagnostics: session.diagnostics,
  };
}

function directorySession(): ControlCenterSession {
  const session = sessionFixture();
  session.agents = names.map(([id, displayName, kind]) =>
    id === 'codex'
      ? providerAgentFixture({
          id,
          displayName,
          kind,
          openGapCount: 1,
          observed: {
            state: 'DETACHED',
            reason: null,
            surfaces: [
              {
                surfaceId: 'cli',
                displayName: 'CLI',
                version: '0.147.0',
                detected: true,
                error: null,
              },
            ],
            integration: {
              kind: 'codex-plugin',
              displayName: { zh: 'Sapilume 插件', en: 'Sapilume plugin' },
              configurationName: { zh: 'MCP', en: 'MCP' },
              installed: true,
              version: '0.1.0',
              configured: true,
            },
          },
        })
      : catalogAgentFixture({ id, displayName, kind }),
  );
  session.dataUses = session.dataUses.map((overview) => {
    if (overview.useKind !== 'NEW_CONVERSATION_CAPTURE' && overview.useKind !== 'CONTEXT_DELIVERY') {
      return overview;
    }
    const scope = overview.useKind === 'CONTEXT_DELIVERY' ? exactDataUseScope({ agent: 'registration-codex' }) : dataUseScopeAllAny();
    return {
      ...overview,
      grants: [
        {
          permissionId: `permission-${overview.useKind}`,
          useKind: overview.useKind,
          scope,
          state: 'granted' as const,
          generation: 1,
          retentionPolicy: 'KEEP_UNTIL_USER_DELETES' as const,
          createdAtMs: 1,
          updatedAtMs: 1,
        },
      ],
    };
  });
  return session;
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (match === undefined) throw new Error(`Missing button: ${label}`);
  return match;
}

describe('AgentsPage single Agent directory', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    currentSession = directorySession();
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (process.platform === 'win32') {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
      }
      return;
    }
    await act(async () => root.unmount());
    container.remove();
  });

  const renderPage = async (): Promise<void> => {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AgentsPage eyebrow="05" title="Agents" displayTitle="Agents" />
        </MemoryRouter>,
      );
    });
  };

  it('renders the exact supplied Agent directory and exposes controls only for a real provider', async () => {
    await renderPage();

    for (const [, displayName] of names) {
      expect(container.textContent).toContain(displayName);
    }
    for (const excluded of ['Gemini CLI', 'Kiro', 'Crush', 'Grok Build', 'Cursor', 'DeepSeek Harness']) {
      expect(container.textContent).not.toContain(excluded);
    }
    expect([...container.querySelectorAll('button')].filter((candidate) => candidate.textContent === 'Disable')).toHaveLength(1);
    expect(container.textContent).toContain('Native surfacesTUI · tui');
    expect(container.textContent).toContain('Native surfacesDESKTOP · desktop');
    expect(container.textContent).toContain('Platform scopeMACOS ARM64');
    expect(container.textContent?.match(/Capability evidenceImplementation or verification pending/g)).toHaveLength(names.length);
    expect(container.textContent).not.toContain('IMPLEMENTED_VERIFICATION_PENDING');
    expect(container.textContent).toContain('New conversation capture Granted');
    expect(container.textContent).toContain('Context delivery Granted');
    expect(container.textContent).toContain('1 open gaps');
    expect(container.textContent?.match(/Not connected in this build/g)).toHaveLength(names.length - 1);
  });

  it('renders adverse provider truth and routes every command through the real provider identity', async () => {
    const provider = providerAgentFixture({
      id: 'codex',
      displayName: 'Codex',
      preference: 'disabled',
      observed: {
        state: 'REBIND_REQUIRED',
        reason: {
          code: 'CODEX_REBIND_REQUIRED',
          zh: { title: '需要重绑', impact: '连接不可用', action: '重新绑定 Codex' },
          en: { title: 'Rebind required', impact: 'Connection unavailable', action: 'Rebind Codex' },
        },
        surfaces: [
          {
            surfaceId: 'cli',
            displayName: 'CLI',
            version: null,
            detected: false,
            error: null,
          },
        ],
        integration: null,
      },
    });
    const agent = {
      ...provider,
      surfaces: provider.surfaces.map((surface) => ({
        ...surface,
        evidence: surface.evidence.map((evidence) => ({ ...evidence, limitations: [] })),
      })),
    };
    currentSession = sessionFixture();
    currentSession.agents = [agent];
    const response = commandResponse(currentSession);
    mocks.setAgentConnectionPreference.mockResolvedValue(response);
    mocks.rebindAgent.mockResolvedValue(response);
    mocks.reprobeAgents.mockResolvedValue(response);

    await renderPage();

    expect(container.textContent).toContain('Disabled');
    expect(container.textContent).toContain('Rebind required');
    expect(container.textContent).toContain('New conversation capture Not granted');
    expect(container.textContent).toContain('No open gaps');
    expect(container.textContent).toContain('Rebind Codex');
    expect(container.textContent).not.toContain('Platform limitations');

    await act(async () => button(container, 'Enable').click());
    expect(mocks.setAgentConnectionPreference).toHaveBeenCalledWith('registration-codex', 'enabled');
    expect(mocks.replaceAgents).toHaveBeenCalledWith(response);

    await act(async () => button(container, 'Rebind').click());
    expect(mocks.rebindAgent).toHaveBeenCalledWith('registration-codex');

    await act(async () => button(container, 'View details').click());
    expect(mocks.openInspector).toHaveBeenCalledWith({ kind: 'agent', id: 'registration-codex' }, expect.any(HTMLButtonElement));

    await act(async () => button(container, 'Re-detect').click());
    expect(mocks.reprobeAgents).toHaveBeenCalledOnce();
  });

  it('shows provider and reprobe failures without replacing the last known directory', async () => {
    mocks.setAgentConnectionPreference.mockRejectedValue(new Error('preference failed'));
    mocks.reprobeAgents.mockRejectedValue(new Error('reprobe failed'));
    await renderPage();

    await act(async () => button(container, 'Disable').click());
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(mocks.replaceAgents).not.toHaveBeenCalled();

    await act(async () => button(container, 'Re-detect').click());
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(2);
    expect(container.textContent).toContain('Codex');
  });

  it('renders no page before bootstrap and the canonical empty state afterwards', async () => {
    currentSession = null;
    await renderPage();
    expect(container.textContent).toBe('');

    currentSession = sessionFixture();
    await renderPage();
    expect(container.textContent).toContain('No supported agent is registered yet.');
  });
});
