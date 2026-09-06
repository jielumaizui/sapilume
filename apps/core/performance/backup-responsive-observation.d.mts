export interface BackupResponsiveObservation {
  readonly elapsedMs: number;
  readonly rssDeltaBytes: number;
  readonly mainRssBaselineBytes: number;
  readonly mainRssPeakBytes: number;
  readonly mainRssPeakDeltaBytes: number;
  readonly workerRssPeakBytes: number;
  readonly rssAggregation: 'MAIN_PEAK_DELTA_PLUS_WORKER_PEAK';
  readonly maxProgressIntervalByPhase: Readonly<Record<string, number>>;
  readonly lagSamples: readonly number[];
  readonly progressFirstMs: number;
  readonly progressIntervalsMs: readonly number[];
}

export function observeResponsiveOperation(
  tracker: {
    begin(operation: string): void;
    status(): { readonly state: string; readonly phase?: string };
    end(): void;
  },
  operation: string,
  run: (observeWorker: (residentBytes: number) => void) => Promise<void>,
  environment?: {
    readonly now?: () => number;
    readonly memoryUsage?: () => { readonly rss: number };
    readonly setInterval?: (callback: () => void, delayMs: number) => unknown;
    readonly clearInterval?: (timer: unknown) => void;
  },
): Promise<BackupResponsiveObservation>;
