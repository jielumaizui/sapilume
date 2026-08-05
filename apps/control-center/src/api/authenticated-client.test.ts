import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControlCenterSession } from '@sapilume/core/control-center-contract';
import { AuthenticatedClient } from './authenticated-client';

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function sessionFixture(): ControlCenterSession {
  return {
    sessionId: 'session-1',
    csrfToken: 'csrf-1',
    userControl: {
      userId: 'user-1',
      locale: 'en',
      onboardingStep: 'done',
      defaultProjectId: null,
    },
    projects: [],
    dataUses: [
      { useKind: 'NEW_CONVERSATION_CAPTURE', state: 'revoked', generation: 1 },
      { useKind: 'CONTEXT_DELIVERY', state: 'revoked', generation: 1 },
    ],
    agents: [],
    needsAttention: [],
    diagnostics: {
      coreVersion: '0.0.0',
      pendingJobs: 0,
      failedJobs: 0,
      recentActivity: [],
    },
    controlCenterAddress: 'http://sapilume-test.localhost:23117/',
  };
}

describe('authenticated browser client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('consumes a deep-link bootstrap ticket without replacing the route', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: {
        hash: '#sapilume-bootstrap=one-time-ticket',
        pathname: '/agents',
        search: '?inspect=agent',
      },
      history: { replaceState },
      localStorage,
      sessionStorage,
    });
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...sessionFixture(),
          sessionToken: 'session-token-with-more-than-thirty-two-characters',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', request);

    await new AuthenticatedClient().loadSession();

    expect(request).toHaveBeenCalledWith('/api/v1/session/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: 'one-time-ticket' }),
    });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/agents?inspect=agent');
    expect(localStorage.getItem('sapilume.web-session.v1')).toMatch(/session-token/);
    expect(sessionStorage.getItem('sapilume.web-session.v1')).toBeNull();
  });

  it('migrates the legacy tab token once and sends the explicit session header', async () => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    sessionStorage.setItem('sapilume.web-session.v1', 'legacy-token');
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: vi.fn() },
      localStorage,
      sessionStorage,
    });
    const request = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(sessionFixture()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', request);

    await new AuthenticatedClient().loadSession();

    expect(request).toHaveBeenCalledWith('/api/v1/session', {
      headers: { 'x-sapilume-web-session': 'legacy-token' },
    });
    expect(localStorage.getItem('sapilume.web-session.v1')).toBe('legacy-token');
    expect(sessionStorage.getItem('sapilume.web-session.v1')).toBeNull();
  });
});
