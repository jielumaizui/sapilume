/**
 * Platform Adapter seam. Domain and application code never hardcode OS
 * paths, browser commands or launcher mechanics; they depend on this port.
 * F0-01 only needs a data directory and browser opening; the current-user
 * launcher arrives with its F0-11 distribution consumer.
 */
export interface PlatformAdapter {
  readonly kind: string;
  defaultDataDir(): string;
  openBrowser(url: string): Promise<void>;
}

/** Test/development adapter: no OS side effects, records opened URLs. */
export class FakePlatformAdapter implements PlatformAdapter {
  readonly kind = 'fake';
  readonly openedUrls: string[] = [];

  constructor(private readonly dataDir: string) {}

  defaultDataDir(): string {
    return this.dataDir;
  }

  openBrowser(url: string): Promise<void> {
    this.openedUrls.push(url);
    return Promise.resolve();
  }
}
