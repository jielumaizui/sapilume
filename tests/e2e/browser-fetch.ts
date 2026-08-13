import type { Page, Route } from '@playwright/test';

export interface BrowserFetchedResponse {
  readonly status: number;
  readonly body: unknown;
}

/**
 * macOS has no wildcard localhost DNS, so Node-side route.fetch()/request.get
 * cannot reach the canonical sapilume-*.localhost origin while Chromium
 * resolves it natively. Replays the intercepted request from inside the page
 * (same origin, same method/headers/body) so interception assertions stay
 * real on this platform.
 */
export async function routeFetchViaPage(page: Page, route: Route): Promise<BrowserFetchedResponse> {
  const request = route.request();
  return page.evaluate(
    async ([url, method, headers, body]) => {
      const response = await fetch(url, {
        method,
        headers,
        ...(body === null ? {} : { body }),
      });
      return { status: response.status, body: (await response.json()) as unknown };
    },
    [request.url(), request.method(), request.headers(), request.postData()] as const,
  );
}
