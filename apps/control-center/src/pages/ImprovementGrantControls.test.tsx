// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evolutionClient } from '../api/evolution-client';
import { evolutionText } from '../i18n/evolution';
import { providerAgentFixture } from '../test-support/agent-fixture';
import { sessionFixture } from '../test-support/session-fixture';
import { ImprovementGrantControls } from './ImprovementGrantControls';

vi.mock('../session/SessionProvider', () => ({
  useSession: () => ({
    session: { ...sessionFixture(), agents: [providerAgentFixture({ id: 'codex', displayName: 'Codex', registrationId: 'agent-codex' })] },
  }),
}));

it('requires an Agent and exact Source before granting, and sends the selected scope', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const grant = vi.spyOn(evolutionClient, 'grant').mockResolvedValue({} as never);
  const mutate = vi.fn(async (operation: () => Promise<unknown>) => {
    await operation();
    return true;
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ImprovementGrantControls overview={{ programmeId: 'programme' } as never} busy={false} label={(key) => evolutionText(key, 'en')} mutate={mutate} />,
      ),
    );
    const button = [...container.querySelectorAll('button')].find((entry) => entry.textContent === 'Grant local improvement analysis');
    const agent = container.querySelector('select');
    const source = container.querySelector('input:not([type="radio"])');
    const allSources =
      container.querySelector<HTMLInputElement>('input[type="radio"][value="ANY"]') ?? container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1];
    if (button === undefined || agent === null || source === null || allSources === undefined) throw new Error('grant controls missing');
    expect(button.disabled).toBe(true);
    await act(async () => {
      agent.value = 'agent-codex';
      agent.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(button.disabled).toBe(true);
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setValue === undefined) throw new Error('native input setter missing');
      setValue.call(source, ' source-1 ');
      source.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(grant).toHaveBeenCalledWith({ programmeId: 'programme', agentRegistrationId: 'agent-codex', sourceScope: { mode: 'EXACT', sourceId: 'source-1' } });
    await act(async () => allSources.click());
    await act(async () => button.click());
    expect(grant).toHaveBeenLastCalledWith({ programmeId: 'programme', agentRegistrationId: 'agent-codex', sourceScope: { mode: 'ANY' } });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
