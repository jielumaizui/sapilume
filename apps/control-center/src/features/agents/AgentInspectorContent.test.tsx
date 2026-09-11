// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dataUseScopeAllAny, exactDataUseScope } from '@sapilume/core/data-lifecycle-contract';
import type { ProviderAgentListEntry } from '@sapilume/core/agent-connection-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import { providerAgentFixture } from '../../test-support/agent-fixture';
import { sessionFixture } from '../../test-support/session-fixture';
import { AgentInspectorContent } from './AgentInspectorContent';

const agent: ProviderAgentListEntry = providerAgentFixture({
  id: 'codex',
  displayName: 'Codex',
  openGapCount: 2,
  observed: {
    state: 'DETACHED',
    reason: null,
    surfaces: [],
    integration: {
      kind: 'codex-plugin',
      displayName: { zh: 'Sapilume 插件', en: 'Sapilume plugin' },
      configurationName: { zh: 'MCP', en: 'MCP' },
      installed: true,
      version: '0.1.0',
      configured: false,
    },
  },
});
const session = sessionFixture();

describe('AgentInspectorContent', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  });

  const renderInspector = async (inspectedAgent: ProviderAgentListEntry, dataUses: readonly DataUseOverview[] = session.dataUses): Promise<void> => {
    await act(async () => root.render(<AgentInspectorContent agent={inspectedAgent} locale="en" dataUses={dataUses} />));
  };

  it('renders adapter-owned integration and configuration truth', async () => {
    await renderInspector(agent);

    expect(container.textContent).toContain('Sapilume plugin');
    expect(container.textContent).toContain('Installed · 0.1.0');
    expect(container.textContent).toContain('MCP');
    expect(container.textContent).toContain('Not configured');
    expect(container.textContent).toContain('Implementation or verification pending');
    expect(container.textContent).toContain('New conversation captureNot granted');
    expect(container.textContent).toContain('open gaps2');
    expect(container.textContent).toContain('tui / vtest-v1');
  });

  it('renders disabled, repair, native-surface and granted-permission states truthfully', async () => {
    const provider = providerAgentFixture({
      id: 'codex',
      displayName: 'Codex',
      preference: 'disabled',
      openGapCount: 0,
      observed: {
        state: 'ERROR',
        reason: {
          code: 'CODEX_INSTALLATION_REPAIR_REQUIRED',
          zh: { title: '安装需修复', impact: '无法连接', action: '修复安装' },
          en: {
            title: 'Installation repair required',
            impact: 'Connection unavailable',
            action: 'Repair installation',
          },
        },
        surfaces: [
          { surfaceId: 'cli', displayName: 'CLI', version: '0.147.0', detected: true, error: null },
          { surfaceId: 'tui', displayName: 'TUI', version: null, detected: true, error: null },
          { surfaceId: 'ide', displayName: 'IDE', version: null, detected: false, error: null },
        ],
        integration: {
          kind: 'codex-plugin',
          displayName: { zh: 'Sapilume 插件', en: 'Sapilume plugin' },
          configurationName: { zh: 'MCP', en: 'MCP' },
          installed: false,
          version: null,
          configured: true,
        },
      },
    });
    const inspectedAgent: ProviderAgentListEntry = {
      ...provider,
      surfaces: provider.surfaces.map((surface) => ({
        ...surface,
        evidence: surface.evidence.map((evidence) => ({ ...evidence, limitations: [] })),
      })),
    };
    const dataUses = session.dataUses.map((overview) => {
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

    await renderInspector(inspectedAgent, dataUses);

    expect(container.textContent).toContain('Disabled');
    expect(container.textContent).toContain('Installation repair required');
    expect(container.textContent).toContain('Connection unavailable');
    expect(container.textContent).toContain('Installed version0.147.0');
    expect(container.textContent).toContain('CLIDetected · 0.147.0');
    expect(container.textContent).toContain('TUIDetected');
    expect(container.textContent).toContain('IDENot detected');
    expect(container.textContent).toContain('Sapilume pluginNot installed');
    expect(container.textContent).toContain('MCPConfigured');
    expect(container.textContent).toContain('New conversation captureGranted');
    expect(container.textContent).toContain('Context deliveryGranted');
    expect(container.textContent).toContain('Repair guidanceRepair installation');
    expect(container.textContent).toContain('CODEX_INSTALLATION_REPAIR_REQUIRED');
    expect(container.textContent).not.toContain('Platform limitations');
  });

  it('omits integration facts when the adapter reports no integration', async () => {
    const withoutIntegration = providerAgentFixture({
      id: 'codex',
      displayName: 'Codex',
      observed: { state: 'CONNECTED', reason: null, surfaces: [], integration: null },
    });

    await renderInspector(withoutIntegration);

    expect(container.textContent).toContain('Installed versionNot detected');
    expect(container.textContent).not.toContain('MCP');
    expect(container.textContent).toContain('Repair guidanceNo repair needed');
  });
});
