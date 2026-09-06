// @vitest-environment happy-dom

import type { GardenSummaryResponse } from '@sapilume/core/control-center/discovery-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionFixture } from '../../test-support/session-fixture';
import { GardenExperience } from './GardenExperience';

const { gardenSummary } = vi.hoisted(() => ({ gardenSummary: vi.fn() }));

vi.mock('../../api/discovery-client', () => ({ discoveryClient: { gardenSummary } }));
vi.mock('../../session/SessionProvider', () => ({ useSession: () => ({ session: sessionFixture() }) }));
vi.mock('../../preferences/UiPreferencesProvider', () => ({
  useUiPreferences: () => ({ resolvedTheme: 'dawn', resolvedMotion: 'full' }),
}));
vi.mock('./GardenExperienceSections', () => ({
  GardenHero: ({ formingCount }: { formingCount: number }) => <output data-testid="forming-count">{formingCount}</output>,
  GardenEcosystem: () => null,
  GardenLowerPanels: () => null,
}));

function summary(readiness: 'UPDATING' | 'CURRENT', formingOperations: number): GardenSummaryResponse {
  return {
    allowedSources: 0,
    formingOperations,
    formingProposals: 0,
    activeCognitions: 0,
    deliverableInfluences: 0,
    readModel: {
      schemaVersion: 1,
      ownerWatermark: formingOperations,
      latestWrittenOwnerWatermark: readiness === 'CURRENT' ? formingOperations : formingOperations + 1,
      displayCacheGeneration: 1,
      permissionGeneration: 1,
      deletionGeneration: 0,
      readiness,
      backlogCount: readiness === 'CURRENT' ? 0 : 1,
      lastErrorCode: null,
    },
  };
}

describe('Garden read-model convergence', () => {
  let container: HTMLDivElement;
  let root: Root | null;
  let inFlight: number;
  let maxInFlight: number;
  let aborted: number;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    inFlight = 0;
    maxInFlight = 0;
    aborted = 0;
    const responses = [summary('UPDATING', 1), summary('CURRENT', 2)];
    gardenSummary.mockReset().mockImplementation(
      (signal: AbortSignal) =>
        new Promise<GardenSummaryResponse>((resolve, reject) => {
          const response = responses[gardenSummary.mock.calls.length - 1];
          if (response === undefined) {
            reject(new Error('unexpected convergence read'));
            return;
          }
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            inFlight -= 1;
          };
          const timer = window.setTimeout(() => {
            finish();
            resolve(response);
          }, 400);
          signal.addEventListener(
            'abort',
            () => {
              if (settled) return;
              window.clearTimeout(timer);
              finish();
              aborted += 1;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('lets a 400ms healthy read settle before scheduling the next poll', async () => {
    await act(async () => root?.render(<GardenExperience eyebrow="Garden" />));
    expect(gardenSummary).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(container.querySelector('[data-testid="forming-count"]')?.textContent).toBe('1');
    await act(async () => vi.advanceTimersByTimeAsync(249));
    expect(gardenSummary).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(gardenSummary).toHaveBeenCalledTimes(2);

    await act(async () => vi.advanceTimersByTimeAsync(399));
    expect(gardenSummary).toHaveBeenCalledTimes(2);
    expect(aborted).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(1));

    expect(container.querySelector('[data-testid="forming-count"]')?.textContent).toBe('2');
    expect(maxInFlight).toBe(1);
    expect(inFlight).toBe(0);
    expect(aborted).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(gardenSummary).toHaveBeenCalledTimes(2);
  });

  it('aborts the one admitted read and removes its timer on unmount', async () => {
    await act(async () => root?.render(<GardenExperience eyebrow="Garden" />));
    expect(inFlight).toBe(1);
    await act(async () => root?.unmount());
    root = null;

    expect(aborted).toBe(1);
    expect(inFlight).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
