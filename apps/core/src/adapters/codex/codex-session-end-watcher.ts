import {
  CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
  type CodexSessionEndWatchRequest,
  type CodexSessionEndWatchResponse,
} from '@sapilume/contracts/codex-connector-extension-contract';

export interface ProcessStartMarkerProbe {
  /** One bounded platform read for every currently watched PID. */
  readStartMarkers(pids: readonly number[]): Promise<ReadonlyMap<number, string>>;
}

export class ProcessStartMarkerProbeFailed extends Error {
  readonly code = 'PROCESS_START_MARKER_PROBE_FAILED';

  constructor(cause: unknown) {
    super('the Codex host process start marker could not be read', { cause });
    this.name = 'ProcessStartMarkerProbeFailed';
  }
}

export class SessionEndWatchCapacityExceeded extends Error {
  readonly code = 'SESSION_END_WATCH_CAPACITY_EXCEEDED';

  constructor() {
    super('the bounded Codex host-process watch registry is full');
    this.name = 'SessionEndWatchCapacityExceeded';
  }
}

export class SessionEndWatcherClosed extends Error {
  readonly code = 'SESSION_END_WATCHER_CLOSED';

  constructor() {
    super('the Codex host-process watch registry is closed');
    this.name = 'SessionEndWatcherClosed';
  }
}

interface SessionWatch {
  readonly request: CodexSessionEndWatchRequest;
  settlement: Promise<boolean> | null;
}

function watchKey(request: Pick<CodexSessionEndWatchRequest, 'connectorInstallationId' | 'nativeSessionId'>): string {
  return `${request.connectorInstallationId}\u0000${request.nativeSessionId}`;
}

function sameProcess(left: SessionWatch, right: CodexSessionEndWatchRequest): boolean {
  return left.request.hostProcess.pid === right.hostProcess.pid && left.request.hostProcess.startedAt === right.hostProcess.startedAt;
}

/**
 * Codex adapter-owned, in-memory lifecycle observer. Non-terminal Hooks only register
 * a watch; SessionEnd remains authoritative when present. When Codex omits
 * SessionEnd (notably `codex exec` 0.146), the exact host PID + start marker
 * disappearing is the positive terminal fact that closes the native session.
 */
export class SessionEndWatcher {
  private readonly watches = new Map<string, SessionWatch>();
  private timer: NodeJS.Timeout | null = null;
  private pollInFlight: Promise<void> | null = null;
  private closed = false;
  private failureEpisodeActive = false;

  constructor(
    private readonly probe: ProcessStartMarkerProbe,
    private readonly pollIntervalMs: number,
    private readonly maxWatches: number,
    private readonly onHostExited: (request: {
      readonly connectorInstallationId: string;
      readonly nativeSessionId: string;
      readonly reason: string;
    }) => Promise<void> | void,
    private readonly onError: (error: unknown) => Promise<void> | void = () => undefined,
    private readonly onRecovered: () => Promise<void> | void = () => undefined,
  ) {}

  async register(request: CodexSessionEndWatchRequest): Promise<CodexSessionEndWatchResponse> {
    if (this.closed) throw new SessionEndWatcherClosed();

    const markers = await this.probe.readStartMarkers([request.hostProcess.pid]);
    const observedMarker = markers.get(request.hostProcess.pid) ?? null;
    if (this.closed) throw new SessionEndWatcherClosed();
    if (observedMarker !== request.hostProcess.startedAt) {
      return { extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION, outcome: 'ENDED' };
    }

    const key = watchKey(request);
    const existing = this.watches.get(key);
    if (existing !== undefined && sameProcess(existing, request)) {
      return {
        extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
        outcome: 'ALREADY_WATCHING',
      };
    }
    if (existing === undefined && this.watches.size >= this.maxWatches) {
      throw new SessionEndWatchCapacityExceeded();
    }

    this.watches.set(key, { request, settlement: null });
    this.ensureTimer();
    return {
      extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
      outcome: existing === undefined ? 'WATCHING' : 'WATCH_REPLACED',
    };
  }

  /** A real SessionEnd owns closure and retires the supplemental host-exit watch. */
  async cancel(request: Pick<CodexSessionEndWatchRequest, 'connectorInstallationId' | 'nativeSessionId'>): Promise<void> {
    const key = watchKey(request);
    const watch = this.watches.get(key);
    this.watches.delete(key);
    this.clearTimerWhenIdle();
    if (watch?.settlement !== null && watch?.settlement !== undefined) await watch.settlement;
    if (this.watches.size === 0) await this.finishFailureEpisode();
  }

  async pollNow(): Promise<void> {
    if (this.closed) return;
    if (this.pollInFlight !== null) return this.pollInFlight;
    const polling = this.pollSnapshot([...this.watches.entries()]);
    this.pollInFlight = polling.finally(() => {
      this.pollInFlight = null;
      this.clearTimerWhenIdle();
    });
    return this.pollInFlight;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.watches.clear();
    await this.pollInFlight;
  }

  private ensureTimer(): void {
    if (this.timer !== null || this.closed) return;
    this.timer = setInterval(() => {
      void this.pollNow().catch((error: unknown) => this.reportError(error));
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  private clearTimerWhenIdle(): void {
    if (this.watches.size !== 0 || this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async pollSnapshot(snapshot: Array<[string, SessionWatch]>): Promise<void> {
    if (snapshot.length === 0) return;
    let markers: ReadonlyMap<number, string>;
    try {
      markers = await this.probe.readStartMarkers([...new Set(snapshot.map(([, watch]) => watch.request.hostProcess.pid))]);
    } catch (error) {
      const stillRelevant = snapshot.some(([key, watch]) => this.watches.get(key) === watch);
      if (!stillRelevant) {
        await this.finishFailureEpisode();
        return;
      }
      await this.reportError(error);
      return;
    }
    const results = await Promise.all(snapshot.map(([key, watch]) => this.pollOne(key, watch, markers.get(watch.request.hostProcess.pid) ?? null)));
    if (results.every(Boolean)) await this.finishFailureEpisode();
  }

  private async pollOne(key: string, watch: SessionWatch, marker: string | null): Promise<boolean> {
    if (marker === watch.request.hostProcess.startedAt) return true;
    // A later Stop may have replaced this native session's host identity while
    // the old probe was in flight. Only the currently registered watch closes.
    if (this.watches.get(key) !== watch) return true;
    watch.settlement = this.endSession(watch.request).then(
      () => true,
      async (error: unknown) => {
        await this.reportError(error);
        return false;
      },
    );
    const ended = await watch.settlement;
    if (ended && this.watches.get(key) === watch) {
      this.watches.delete(key);
    }
    return ended;
  }

  private endSession(request: CodexSessionEndWatchRequest): Promise<void> {
    return Promise.resolve(
      this.onHostExited({
        connectorInstallationId: request.connectorInstallationId,
        nativeSessionId: request.nativeSessionId,
        reason: 'codex_host_process_exited',
      }),
    );
  }

  private async reportError(error: unknown): Promise<void> {
    this.failureEpisodeActive = true;
    try {
      await this.onError(error);
    } catch (reportingError) {
      process.stderr.write(
        `[sapilume] session-end watcher error reporting failed (${reportingError instanceof Error ? reportingError.name : 'UnknownError'})\n`,
      );
    }
  }

  private async finishFailureEpisode(): Promise<void> {
    if (!this.failureEpisodeActive) return;
    this.failureEpisodeActive = false;
    try {
      await this.onRecovered();
    } catch (error) {
      await this.reportError(error);
    }
  }
}
