// @vitest-environment happy-dom

import type { GardenSummaryResponse } from '@sapilume/core/control-center/discovery-contract';
import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionFixture } from '../../test-support/session-fixture';
import { GardenExperience } from './GardenExperience';

const { gardenSummary } = vi.hoisted(() => ({ gardenSummary: vi.fn() }));
let currentSession = sessionFixture();

vi.mock('../../api/discovery-client', () => ({ discoveryClient: { gardenSummary } }));
vi.mock('../../session/SessionProvider', () => ({ useSession: () => ({ session: currentSession }) }));
vi.mock('../../preferences/UiPreferencesProvider', () => ({
  useUiPreferences: () => ({ resolvedTheme: 'dawn', resolvedMotion: 'full' }),
}));
vi.mock('./GardenExperienceSections', () => ({
  GardenHero: ({ formingCount }: { formingCount: number }) => <output data-testid="forming-count">{formingCount}</output>,
  GardenEcosystem: ({ manualPause, onPauseChange }: { manualPause: boolean; onPauseChange: (value: boolean) => void }) => (
    <button data-testid="manual-pause" aria-pressed={manualPause} onClick={() => onPauseChange(!manualPause)}>
      Pause
    </button>
  ),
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
  let previousManualPause: string | null;

  beforeEach(() => {
    previousManualPause = window.localStorage.getItem('sapilume.garden.manual-pause.v1');
    currentSession = sessionFixture();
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
    const failures: unknown[] = [];
    try {
      if (root !== null) await act(async () => root?.unmount());
    } catch (error) {
      failures.push(error);
    }
    try {
      if (previousManualPause === null) window.localStorage.removeItem('sapilume.garden.manual-pause.v1');
      else window.localStorage.setItem('sapilume.garden.manual-pause.v1', previousManualPause);
    } catch (error) {
      failures.push(error);
    } finally {
      container.remove();
      vi.useRealTimers();
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Garden fixture cleanup failed');
  });

  it('hides an invalidated summary at commit while retaining the manual pause preference', async () => {
    let resolve!: (value: GardenSummaryResponse) => void;
    gardenSummary
      .mockReset()
      .mockResolvedValueOnce(summary('CURRENT', 7))
      .mockReturnValueOnce(
        new Promise<GardenSummaryResponse>((done) => {
          resolve = done;
        }),
      );
    const observations: boolean[] = [];
    function ObserveCommit({ changed }: { changed: boolean }) {
      useLayoutEffect(() => {
        if (changed) observations.push(container.querySelector('[data-testid="forming-count"]') === null);
      }, [changed]);
      return null;
    }
    const render = (changed: boolean) =>
      root?.render(
        <>
          <GardenExperience eyebrow="Garden" />
          <ObserveCommit changed={changed} />
        </>,
      );
    try {
      await act(async () => {
        render(false);
      });
      expect(container.querySelector('[data-testid="forming-count"]')?.textContent).toBe('7');
      const pause = container.querySelector<HTMLButtonElement>('[data-testid="manual-pause"]')!;
      if (pause.getAttribute('aria-pressed') !== 'true')
        await act(async () => {
          pause.click();
        });
      currentSession = {
        ...currentSession,
        readModels: {
          ...currentSession.readModels,
          garden: {
            ...currentSession.readModels.garden,
            permissionGeneration: currentSession.readModels.garden.permissionGeneration + 1,
          },
        },
      };
      await act(async () => {
        render(true);
      });
      expect(observations).toEqual([true]);
      expect(gardenSummary).toHaveBeenCalledTimes(2);
      await act(async () => {
        resolve(summary('CURRENT', 8));
      });
      expect(container.querySelector('[data-testid="forming-count"]')?.textContent).toBe('8');
      expect(container.querySelector('[data-testid="manual-pause"]')?.getAttribute('aria-pressed')).toBe('true');
    } finally {
      await act(async () => {
        resolve(summary('CURRENT', 8));
      });
    }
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
