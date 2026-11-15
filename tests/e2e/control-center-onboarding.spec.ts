import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Browser,
  canonicalUrl,
  createHttpServer,
  dataDir,
  expect,
  expectGardenHealthy,
  expectNoSeriousAccessibilityViolations,
  freePort,
  htmlLang,
  navigateTo,
  openControlCenter,
  openReadyControlCenter,
  type Page,
  routeFetchViaPage,
  test,
} from './control-center-fixture';

interface DisplayCacheSnapshot {
  readonly records: ReadonlyArray<Record<string, unknown>>;
  readonly latest: ReadonlyArray<Record<string, unknown>>;
}

async function displayCacheSnapshot(page: Page): Promise<DisplayCacheSnapshot> {
  return page.evaluate(
    () =>
      new Promise<DisplayCacheSnapshot>((resolve, reject) => {
        const request = indexedDB.open('sapilume-display-cache');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction(['records', 'latest'], 'readonly');
          const records = transaction.objectStore('records').getAll();
          const latest = transaction.objectStore('latest').getAll();
          transaction.oncomplete = () => {
            database.close();
            resolve({ records: records.result, latest: latest.result });
          };
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error);
        };
      }),
  );
}

function cacheRecordSpace(entry: Record<string, unknown>): unknown {
  return typeof entry.key === 'object' && entry.key !== null ? Reflect.get(entry.key, 'space') : undefined;
}

function sourceConditionDescriptor(entry: Record<string, unknown> | undefined): unknown {
  if (entry === undefined || typeof entry.snapshot !== 'object' || entry.snapshot === null) return undefined;
  const descriptors = Reflect.get(entry.snapshot, 'descriptors');
  if (typeof descriptors !== 'object' || descriptors === null) return undefined;
  return Reflect.get(descriptors, 'sources');
}

function cacheRecordContainsSource(entry: Record<string, unknown>, displayName: string): boolean {
  if (typeof entry.value !== 'object' || entry.value === null) return false;
  const rows = Reflect.get(entry.value, 'rows');
  const readModel = Reflect.get(entry.value, 'readModel');
  return (
    Array.isArray(rows) &&
    rows.some((row) => typeof row === 'object' && row !== null && Reflect.get(row, 'displayName') === displayName) &&
    typeof readModel === 'object' &&
    readModel !== null &&
    Reflect.get(readModel, 'readiness') === 'CURRENT'
  );
}

test('a direct Control Center address names a missing session instead of falsely blaming Core', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();

  await page.goto(canonicalUrl);

  await expect(
    page.getByText(
      'This Control Center session is missing or no longer valid. Core may still be running. Reopen the Control Center from Sapilume to create a new session.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByText('Cannot reach the Sapilume local service. Make sure core is running, then reload.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reload page', exact: true })).toHaveCount(0);
  await context.close();
});

test('first visit exposes and persists language choices from the bookmark step', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openControlCenter(page);

  await expect(page.getByText('建议将此 Sapilume 本机地址添加到浏览器收藏夹，便于以后打开总控中心。')).toBeVisible();
  await expect(page.getByText('We recommend bookmarking this local Sapilume address so you can reopen the Control Center easily.')).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: '我知道了，继续 / Got it, continue',
      exact: true,
    }),
  ).toBeVisible();
  const chineseButton = page.getByRole('button', { name: '中文', exact: true });
  const englishButton = page.getByRole('button', { name: 'English', exact: true });
  await expect(chineseButton).toBeVisible();
  await expect(englishButton).toBeVisible();
  expect(await htmlLang(page)).toBe('en');

  await chineseButton.click();
  await expect(chineseButton).toHaveClass(/active/);
  expect(await htmlLang(page)).toBe('zh');
  await page.reload();
  await expect(chineseButton).toHaveClass(/active/);
  await expect(englishButton).toBeVisible();
  expect(await htmlLang(page)).toBe('zh');

  await englishButton.click();
  await expect(englishButton).toHaveClass(/active/);
  expect(await htmlLang(page)).toBe('en');
  await page.reload();
  await expect(englishButton).toHaveClass(/active/);
  expect(await htmlLang(page)).toBe('en');

  expect(page.url()).toBe(canonicalUrl);
  expect((await context.cookies()).find((cookie) => cookie.name === 'sapilume_session')).toBeUndefined();
  const storedSession = await page.evaluate(() => localStorage.getItem('sapilume.web-session.v1'));
  expect(storedSession).toMatch(/^[^.]+\.[^.]+$/);
  expect(await page.evaluate(() => sessionStorage.getItem('sapilume.web-session.v1'))).toBeNull();

  // The document CSP blocks same-host/different-port requests outright. A
  // second page navigated to the attacker origin shares the browser's Cookie
  // jar while bypassing the document CSP, so its same-origin fetch separately
  // proves that no ambient Sapilume credential would cross the port boundary.
  // (Node-side request replay cannot resolve *.localhost on macOS; the
  // browser resolves it natively.) The product transport's no-arbitrary-URL
  // interface is covered by ControlCenterClient tests.
  const attackerPort = await freePort();
  let resolveHeaders: (headers: Record<string, string | string[] | undefined>) => void = () => {};
  const receivedHeaders = new Promise<Record<string, string | string[] | undefined>>((resolve) => {
    resolveHeaders = resolve;
  });
  const attacker = createHttpServer((request, response) => {
    resolveHeaders(request.headers);
    response.writeHead(200, {
      'access-control-allow-origin': new URL(canonicalUrl).origin,
      'content-type': 'text/plain',
    });
    response.end('ok');
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    attacker.once('error', onError);
    attacker.listen(attackerPort, '127.0.0.1', () => {
      attacker.off('error', onError);
      resolve();
    });
  });
  try {
    const attackerUrl = new URL(canonicalUrl);
    attackerUrl.port = String(attackerPort);
    attackerUrl.pathname = '/probe';
    await expect(page.evaluate((url) => fetch(url).then((response) => response.text()), attackerUrl.href)).rejects.toThrow('Failed to fetch');
    const attackerPage = await context.newPage();
    try {
      await attackerPage.goto(attackerUrl.origin);
      const probed = await attackerPage.evaluate(() => fetch('/probe').then((response) => response.text()));
      expect(probed).toBe('ok');
    } finally {
      await attackerPage.close();
    }
    const headers = await receivedHeaders;
    expect(headers['cookie']).toBeUndefined();
    expect(headers['x-sapilume-web-session']).toBeUndefined();
  } finally {
    const closed = new Promise<void>((resolve, reject) => {
      attacker.close((error) => (error === undefined ? resolve() : reject(error)));
    });
    attacker.closeAllConnections();
    let closeDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closed,
        new Promise<never>((_resolve, reject) => {
          closeDeadline = setTimeout(() => reject(new Error('attacker server did not close')), 2_000);
        }),
      ]);
    } finally {
      clearTimeout(closeDeadline);
    }
  }

  await page.getByRole('button', { name: '我知道了，继续 / Got it, continue', exact: true }).click();
  await expect(page.getByText('Choose your language')).toBeVisible();

  await page.reload();
  await expect(page.getByText('Choose your language')).toBeVisible();

  await page.getByRole('button', { name: 'Finish and open the Control Center', exact: true }).click();
  await expectGardenHealthy(page);
  await navigateTo(page, '/settings');
  await expect(page.getByText(canonicalUrl)).toBeVisible();
  expect(await htmlLang(page)).toBe('en');
  await context.close();
});

test('a fresh browser uses persisted locale, and confirmed language changes survive reload', async ({ browser }: { browser: Browser }) => {
  const setupContext = await browser.newContext({ locale: 'en-US' });
  const setupPage = await setupContext.newPage();
  await openReadyControlCenter(setupPage, 'en');
  await setupContext.close();

  const context = await browser.newContext({ locale: 'zh-CN' });
  const page = await context.newPage();
  await openControlCenter(page);

  await expectGardenHealthy(page);
  expect(await htmlLang(page)).toBe('en');

  await navigateTo(page, '/settings');

  await page.getByRole('button', { name: '中文', exact: true }).click();
  await expect(page.getByRole('heading', { name: '系统设置', exact: true })).toBeVisible();
  expect(await htmlLang(page)).toBe('zh');

  await page.reload();
  await expect(page.getByRole('heading', { name: '系统设置', exact: true })).toBeVisible();
  expect(await htmlLang(page)).toBe('zh');

  await page.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await context.close();
});

test('formal routes support deep links, refresh and browser history', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await expect(page.locator('aside a[aria-current="page"]')).toHaveCount(1);

  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await expect(page).toHaveURL(`${canonicalUrl}agents`);
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Sources', exact: true }).click();
  await expect(page).toHaveURL(`${canonicalUrl}sources`);
  await expect(page.getByRole('heading', { name: 'Sources', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sources', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(`${canonicalUrl}settings`);
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(`${canonicalUrl}sources`);
  await expect(page.getByRole('heading', { name: 'Sources', exact: true })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(`${canonicalUrl}settings`);

  await page.goto(`${canonicalUrl}system`);
  await expect(page.getByRole('heading', { name: 'See the garden—and the health of its roots.', exact: true })).toBeVisible();

  await page.goto(`${canonicalUrl}route-that-does-not-exist`);
  await expect(page.getByRole('heading', { name: 'Page not found', exact: true })).toBeVisible();
  await expect(page.locator('nav a[aria-current="page"]')).toHaveCount(0);

  for (const unknownPath of ['AGENTS', 'agents/extra']) {
    await page.goto(`${canonicalUrl}${unknownPath}`);
    await expect(page.getByRole('heading', { name: 'Page not found', exact: true })).toBeVisible();
    await expect(page.locator('nav a[aria-current="page"]')).toHaveCount(0);
  }
  await context.close();
});

test('the three reading surfaces of the cognition space use real routes and native IndexedDB display cache', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);

  for (const [path, heading, empty] of [
    ['/sources', 'Sources', 'The global cognition space has no sources yet.'],
    ['/workshop', 'Cognition Workshop', 'The global cognition space has no cognition operations yet.'],
    ['/hive', 'Cognition Hive', 'The global cognition space has no usable cognition yet.'],
  ] as const) {
    await navigateTo(page, path);
    await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
    await expect(page.getByText(empty, { exact: true })).toBeVisible();
  }

  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          new Promise<boolean>((resolve, reject) => {
            const request = indexedDB.open('sapilume-display-cache');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const database = request.result;
              if (!database.objectStoreNames.contains('records')) {
                database.close();
                resolve(false);
                return;
              }
              const records = database.transaction('records', 'readonly').objectStore('records').getAll();
              records.onerror = () => reject(records.error);
              records.onsuccess = () => {
                database.close();
                resolve(
                  records.result.length >= 3 &&
                    records.result.every(
                      (record) =>
                        typeof record.cacheKey === 'string' &&
                        Number.isInteger(record.key?.generation) &&
                        Number.isInteger(record.byteSize) &&
                        record.expiresAtMs > record.storedAtMs &&
                        !('projectId' in record.key),
                    ),
                );
              };
            };
          }),
      ),
    )
    .toBe(true);
  await context.close();
});

test('DisplayCache keeps purge and generation adoption ahead of delayed native IndexedDB reads and writes', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const ownerPage = await context.newPage();
  let releaseStaleResponse: () => void = () => {};
  let releaseCurrentResponse: () => void = () => {};
  try {
    await openReadyControlCenter(ownerPage);
    await navigateTo(ownerPage, '/sources');
    await expect(ownerPage.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
    await expect.poll(async () => (await displayCacheSnapshot(ownerPage)).records.some((entry) => cacheRecordSpace(entry) === 'sources')).toBe(true);

    const initial = await displayCacheSnapshot(ownerPage);
    const oldRecord = initial.records.find((entry) => cacheRecordSpace(entry) === 'sources');
    const oldCondition = initial.latest.find((entry) => entry.kind === 'DISPLAY_CACHE_CONDITION');
    expect(typeof oldRecord?.cacheKey).toBe('string');
    expect(oldCondition).toBeDefined();
    const oldCacheKey = oldRecord!.cacheKey as string;
    const oldDescriptor = JSON.stringify(sourceConditionDescriptor(oldCondition));

    const staleWritePage = await context.newPage();
    await staleWritePage.goto(canonicalUrl);
    let staleResponseCaptured!: () => void;
    const staleResponseReady = new Promise<void>((resolve) => {
      staleResponseCaptured = resolve;
    });
    const staleResponseRelease = new Promise<void>((resolve) => {
      releaseStaleResponse = resolve;
    });
    await staleWritePage.route(
      (url) => url.pathname === '/api/v1/sources',
      async (route) => {
        const response = await route.fetch();
        const body = await response.body();
        staleResponseCaptured();
        await staleResponseRelease;
        await route.fulfill({ response, body });
      },
      { times: 1 },
    );
    const staleNavigation = navigateTo(staleWritePage, '/sources');
    await staleResponseReady;

    const delayedReadPage = await context.newPage();
    await delayedReadPage.goto(canonicalUrl);
    await delayedReadPage.evaluate((cacheKey) => {
      const owner = window as typeof window & {
        __sapilumeDisplayCacheReadBarrier?: { blocked: boolean; release: () => void };
      };
      const originalGet = IDBObjectStore.prototype.get;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let armed = true;
      IDBObjectStore.prototype.get = function (query: IDBValidKey | IDBKeyRange): IDBRequest {
        const request = originalGet.call(this, query);
        if (armed && this.name === 'records' && query === cacheKey) {
          armed = false;
          request.addEventListener(
            'success',
            (event) => {
              event.stopImmediatePropagation();
              owner.__sapilumeDisplayCacheReadBarrier!.blocked = true;
              void gate.then(() => {
                IDBObjectStore.prototype.get = originalGet;
                request.onsuccess?.call(request, event);
              });
            },
            { capture: true, once: true },
          );
        }
        return request;
      };
      owner.__sapilumeDisplayCacheReadBarrier = { blocked: false, release };
    }, oldCacheKey);
    await delayedReadPage.route(
      (url) => url.pathname === '/api/v1/sources',
      (route) => route.abort(),
      { times: 1 },
    );
    const delayedReadNavigation = navigateTo(delayedReadPage, '/sources');
    await expect
      .poll(() =>
        delayedReadPage.evaluate(() =>
          Boolean((window as typeof window & { __sapilumeDisplayCacheReadBarrier?: { blocked: boolean } }).__sapilumeDisplayCacheReadBarrier?.blocked),
        ),
      )
      .toBe(true);

    await navigateTo(ownerPage, '/data-privacy');
    const sourcePath = join(dataDir, 'cache-generation-race.md');
    writeFileSync(sourcePath, '# Cache generation race\n\nThe current generation must remain readable.');
    await ownerPage.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(sourcePath);
    await ownerPage.getByRole('button', { name: 'Import this file', exact: true }).click();
    await expect(ownerPage.getByTestId('file-import-result')).toBeVisible();
    await navigateTo(ownerPage, '/sources');
    await expect(ownerPage.getByRole('button', { name: /cache-generation-race\.md/u })).toBeVisible();
    await expect
      .poll(async () => {
        const condition = (await displayCacheSnapshot(ownerPage)).latest.find((entry) => entry.kind === 'DISPLAY_CACHE_CONDITION');
        return JSON.stringify(sourceConditionDescriptor(condition));
      })
      .not.toBe(oldDescriptor);
    await expect
      .poll(async () =>
        (await displayCacheSnapshot(ownerPage)).records.some(
          (entry) => entry.cacheKey !== oldCacheKey && cacheRecordSpace(entry) === 'sources' && cacheRecordContainsSource(entry, 'cache-generation-race.md'),
        ),
      )
      .toBe(true);

    await delayedReadPage.evaluate(() =>
      (window as typeof window & { __sapilumeDisplayCacheReadBarrier?: { release: () => void } }).__sapilumeDisplayCacheReadBarrier?.release(),
    );
    releaseStaleResponse();
    await Promise.all([staleNavigation, delayedReadNavigation]);

    await expect.poll(async () => (await displayCacheSnapshot(ownerPage)).records.some((entry) => entry.cacheKey === oldCacheKey)).toBe(false);
    const settled = await displayCacheSnapshot(ownerPage);
    expect(settled.latest.some((entry) => entry.cacheKey === oldCacheKey)).toBe(false);
    const currentRecord = settled.records.find(
      (entry) => entry.cacheKey !== oldCacheKey && cacheRecordSpace(entry) === 'sources' && cacheRecordContainsSource(entry, 'cache-generation-race.md'),
    );
    expect(currentRecord).toBeDefined();
    const currentCacheKey = currentRecord!.cacheKey as string;
    const accessedBefore = currentRecord!.lastAccessedAtMs as number;

    let currentResponseCaptured!: () => void;
    const currentResponseReady = new Promise<void>((resolve) => {
      currentResponseCaptured = resolve;
    });
    const currentResponseRelease = new Promise<void>((resolve) => {
      releaseCurrentResponse = resolve;
    });
    await ownerPage.route(
      (url) => url.pathname === '/api/v1/sources',
      async (route) => {
        currentResponseCaptured();
        await currentResponseRelease;
        await route.continue();
      },
      { times: 1 },
    );
    await ownerPage.reload();
    await currentResponseReady;
    await expect(ownerPage.getByRole('button', { name: /cache-generation-race\.md/u })).toBeVisible();
    await expect
      .poll(async () => {
        const current = (await displayCacheSnapshot(ownerPage)).records.find((entry) => entry.cacheKey === currentCacheKey);
        return current?.lastAccessedAtMs as number | undefined;
      })
      .toBeGreaterThan(accessedBefore);
    releaseCurrentResponse();
  } finally {
    releaseStaleResponse();
    releaseCurrentResponse();
    await context.close();
  }
});

test('DisplayCache rejects a mismatched latest pointer without deleting the pointed query', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  let releaseRequestedNetwork: () => void = () => {};
  let releasePointedNetwork: () => void = () => {};
  try {
    await openReadyControlCenter(page);
    await navigateTo(page, '/sources');
    await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
    await expect.poll(async () => (await displayCacheSnapshot(page)).records.some((entry) => cacheRecordSpace(entry) === 'sources')).toBe(true);

    const injected = await page.evaluate(
      () =>
        new Promise<{ requestedLookupKey: string; pointedLookupKey: string; pointedCacheKey: string }>((resolve, reject) => {
          const request = indexedDB.open('sapilume-display-cache');
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const database = request.result;
            const transaction = database.transaction(['records', 'latest'], 'readwrite');
            const records = transaction.objectStore('records');
            const latest = transaction.objectStore('latest');
            const all = records.getAll();
            let identities: { requestedLookupKey: string; pointedLookupKey: string; pointedCacheKey: string } | null = null;
            all.onerror = () => reject(all.error);
            all.onsuccess = () => {
              const requested = all.result.find((entry) => entry.key?.space === 'sources');
              if (requested === undefined) {
                transaction.abort();
                reject(new Error('Sources display cache record was not created'));
                return;
              }
              const key = { ...requested.key, queryKey: 'FILE:all:all:all:start:end' };
              const pointedLookupKey = [
                key.installation,
                key.userId,
                key.sessionId,
                key.space,
                key.queryKey,
                key.generation,
                key.permissionGeneration,
                key.deletionGeneration,
                key.schemaVersion,
                key.watermark,
              ].join('\u0000');
              const pointedCacheKey = [pointedLookupKey, key.layoutVersion === 0 ? 'none' : (key.layoutVersion ?? 'none')].join('\u0000');
              const value = {
                ...requested.value,
                totalCount: 1,
                rows: [
                  {
                    sourceId: 'mismatched-latest-source',
                    sourceKind: 'FILE',
                    originAgentId: null,
                    latestRevisionId: 'mismatched-latest-revision',
                    latestRevisionSeq: 1,
                    latestRevisionKind: 'FILE_IMPORTED',
                    displayName: 'Mismatched latest proof',
                    folderId: null,
                    folderPath: null,
                    organizationRevision: 1,
                    receivedAtMs: 1,
                    sourceGeneration: 1,
                    lifecycleState: 'ACTIVE',
                    evidenceSpanCount: 0,
                    referencedOperationCount: 0,
                    coverageState: 'WAITING',
                  },
                ],
              };
              records.put({
                ...requested,
                cacheKey: pointedCacheKey,
                lookupKey: pointedLookupKey,
                key,
                value,
                byteSize: new TextEncoder().encode(JSON.stringify(value)).byteLength,
              });
              latest.put({ lookupKey: pointedLookupKey, cacheKey: pointedCacheKey });
              latest.put({ lookupKey: requested.lookupKey, cacheKey: pointedCacheKey });
              identities = { requestedLookupKey: requested.lookupKey, pointedLookupKey, pointedCacheKey };
            };
            transaction.oncomplete = () => {
              database.close();
              resolve(identities!);
            };
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
          };
        }),
    );

    await navigateTo(page, '/');
    let requestedNetworkCaptured!: () => void;
    const requestedNetworkReady = new Promise<void>((resolve) => {
      requestedNetworkCaptured = resolve;
    });
    const requestedNetworkRelease = new Promise<void>((resolve) => {
      releaseRequestedNetwork = resolve;
    });
    await page.route(
      (url) => url.pathname === '/api/v1/sources',
      async (route) => {
        requestedNetworkCaptured();
        await requestedNetworkRelease;
        await route.continue();
      },
      { times: 1 },
    );
    const requestedNavigation = navigateTo(page, '/sources');
    await requestedNetworkReady;

    await expect(page.getByText('Mismatched latest proof', { exact: true })).toHaveCount(0);
    const rejected = await displayCacheSnapshot(page);
    expect(rejected.latest.some((entry) => entry.lookupKey === injected.requestedLookupKey)).toBe(false);
    expect(rejected.records.some((entry) => entry.cacheKey === injected.pointedCacheKey)).toBe(true);
    expect(rejected.latest.some((entry) => entry.lookupKey === injected.pointedLookupKey && entry.cacheKey === injected.pointedCacheKey)).toBe(true);
    releaseRequestedNetwork();
    await requestedNavigation;
    await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();

    let pointedNetworkCaptured!: () => void;
    const pointedNetworkReady = new Promise<void>((resolve) => {
      pointedNetworkCaptured = resolve;
    });
    const pointedNetworkRelease = new Promise<void>((resolve) => {
      releasePointedNetwork = resolve;
    });
    await page.route(
      (url) => url.pathname === '/api/v1/sources',
      async (route) => {
        pointedNetworkCaptured();
        await pointedNetworkRelease;
        await route.continue();
      },
      { times: 1 },
    );
    await page.getByRole('combobox').first().selectOption('FILE');
    await pointedNetworkReady;
    await expect(page.getByText('Mismatched latest proof', { exact: true })).toBeVisible();
    releasePointedNetwork();
    await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  } finally {
    releaseRequestedNetwork();
    releasePointedNetwork();
    await context.close();
  }
});

test('Sources reports network, authorization, server and schema failures and recovers on a real reread', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);

  const failures: Array<(route: import('@playwright/test').Route) => Promise<void>> = [
    (route) => route.abort('failed'),
    (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'WEB_SESSION_INVALID' } }),
      }),
    (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'SOURCE_READ_FAILED' } }),
      }),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ rows: 'not-a-source-response' }),
      }),
  ];
  for (const fail of failures) {
    await page.route((url) => url.pathname === '/api/v1/sources', fail, { times: 1 });
    await navigateTo(page, '/sources');
    const surface = page.getByRole('region', { name: 'Sources', exact: true });
    await expect(surface).toHaveAttribute('data-read-state', 'failed');
    await expect(surface.getByRole('alert')).toBeVisible();
    await navigateTo(page, '/');
    await navigateTo(page, '/sources');
    await expect(surface).toHaveAttribute('data-read-state', 'ready-empty');
    await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
    await navigateTo(page, '/');
  }
  await context.close();
});

test('global search exposes projection failure instead of presenting stale results as current', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await page.route(
    (url) => url.pathname === '/api/v1/search',
    async (route) => {
      // Replay through the page: Node-side route.fetch cannot resolve the
      // canonical *.localhost host on macOS (see browser-fetch.ts).
      const fetched = await routeFetchViaPage(page, route);
      const body = fetched.body as {
        projections: { workshop: { readiness: string; lastErrorCode: string | null } };
      };
      body.projections.workshop.readiness = 'FAILED';
      body.projections.workshop.lastErrorCode = 'WORKSHOP_SEARCH_FAILED';
      await route.fulfill({
        status: fetched.status,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    },
    { times: 1 },
  );

  await page.getByRole('searchbox', { name: 'Global search' }).fill('missing');
  await expect(page.getByRole('alert')).toContainText('Search indexes have failed and displayed results may be stale');
  await context.close();
});

test('global search explains a discarded stale Reranker result while preserving local order', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await page.route(
    (url) => url.pathname === '/api/v1/search',
    async (route) => {
      const fetched = await routeFetchViaPage(page, route);
      const body = fetched.body as {
        cognitionRetrieval: {
          trace: null | { rerankState: string; rerankCandidateCount: number };
        };
      };
      if (body.cognitionRetrieval.trace === null) throw new Error('expected a live retrieval trace');
      body.cognitionRetrieval.trace.rerankState = 'DISABLED_STALE';
      body.cognitionRetrieval.trace.rerankCandidateCount = 1;
      await route.fulfill({
        status: fetched.status,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    },
    { times: 1 },
  );

  await page.getByRole('searchbox', { name: 'Global search' }).fill('rerank drift');
  await expect(
    page.getByRole('status').filter({
      hasText: 'Rerank eligibility changed; the remote result was discarded and the local order is preserved.',
    }),
  ).toBeVisible();
  await context.close();
});

test('global search renders a cited Evidence Answer as an accessible real DOM surface', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await page.route(
    (url) => url.pathname === '/api/v1/search',
    async (route) => {
      const fetched = await routeFetchViaPage(page, route);
      const body = fetched.body as {
        groups: { cognitions: unknown[] };
        cognitionRetrieval: { state: string; trace: unknown };
        evidenceAnswer: unknown;
      };
      body.groups.cognitions = [
        {
          id: 'cognition-evidence-answer',
          title: 'Grounded orchard fact',
          detail: 'WorldClaim',
          occurredAtMs: 1,
          evidenceSpans: [
            {
              evidenceSpanId: 'span-evidence-answer',
              sourceRevisionId: 'source-revision-evidence-answer',
              sourceId: 'source-evidence-answer',
              revisionSeq: 1,
              fragmentOrdinal: 0,
              role: 'DOCUMENT',
              linkRole: 'BASIS',
              linkOrdinal: 0,
              startUtf8Byte: 0,
              endUtf8Byte: 29,
              quoteSha256: 'a'.repeat(64),
              lineStart: 1,
              lineEnd: 1,
            },
          ],
        },
      ];
      body.cognitionRetrieval = {
        state: 'CURRENT',
        trace: {
          evaluatedAtMs: 1,
          cognitionWatermark: '1',
          contextWatermark: 1,
          eligibilityDigest: 'b'.repeat(64),
          deletionGeneration: 0,
          eligibleCount: 1,
          rejectionCounts: {
            DELIVERY_DENIED: 0,
            INFLUENCE_NOT_RETRIEVAL: 0,
            NOT_YET_EFFECTIVE: 0,
            TEMPORALLY_EXPIRED: 0,
          },
          lexicalCandidateCount: 1,
          lexicalState: 'USED',
          vectorCandidateCount: 0,
          vectorState: 'DISABLED_INDEX',
          vectorReceipt: null,
          relationCandidateCount: 0,
          relationState: 'NOT_USED_NO_MATCHES',
          rerankCandidateCount: 0,
          rerankState: 'DISABLED_PROFILE',
          rerankReceipt: null,
        },
      };
      body.evidenceAnswer = {
        kind: 'ANSWER',
        claims: [{ text: 'The orchard has three trees.', evidenceSpanIds: ['span-evidence-answer'] }],
        qualificationId: 'qualification-evidence-answer',
        bindingDigest: 'c'.repeat(64),
        retrievalMode: 'L1V0N0R0',
        permissionId: 'permission-evidence-answer',
        permissionGeneration: 1,
      };
      await route.fulfill({
        status: fetched.status,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    },
    { times: 1 },
  );

  await page.getByRole('searchbox', { name: 'Global search' }).fill('orchard');
  await expect(page.getByText('The orchard has three trees.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open evidence 1', exact: true })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page, 'Evidence Answer');
  await context.close();
});

test('the display cache falls back after a future external version without deleting it or using old records', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();

  const futureVersion = await page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const blockerRequest = indexedDB.open('sapilume-display-cache');
        blockerRequest.onerror = () => reject(blockerRequest.error);
        blockerRequest.onsuccess = () => {
          const blocker = blockerRequest.result;
          blocker.onversionchange = () => undefined;
          const upgrade = indexedDB.open('sapilume-display-cache', blocker.version + 1);
          upgrade.onerror = () => reject(upgrade.error);
          upgrade.onblocked = () => window.setTimeout(() => blocker.close(), 50);
          upgrade.onsuccess = () => {
            blocker.close();
            const version = upgrade.result.version;
            upgrade.result.close();
            resolve(version);
          };
        };
      }),
  );

  await navigateTo(page, '/');
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        async (expectedVersion) =>
          new Promise<boolean>((resolve, reject) => {
            const request = indexedDB.open('sapilume-display-cache');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const database = request.result;
              const retained =
                database.version === expectedVersion && database.objectStoreNames.contains('records') && database.objectStoreNames.contains('latest');
              database.close();
              resolve(retained);
            };
          }),
        futureVersion,
      ),
    )
    .toBe(true);
  await context.close();
});

test('a blocked display-cache upgrade falls through to the network and later recovers', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  await navigateTo(page, '/');

  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const deletion = indexedDB.deleteDatabase('sapilume-display-cache');
        deletion.onerror = () => reject(deletion.error);
        deletion.onblocked = () => reject(new Error('display cache deletion was blocked'));
        deletion.onsuccess = () => {
          const request = indexedDB.open('sapilume-display-cache', 2);
          request.onerror = () => reject(request.error);
          request.onupgradeneeded = () => {
            request.result.createObjectStore('records', { keyPath: 'cacheKey' });
            request.result.createObjectStore('latest', { keyPath: 'lookupKey' });
          };
          request.onsuccess = () => {
            const blocker = request.result;
            blocker.onversionchange = () => undefined;
            (window as typeof window & { sapilumeCacheBlocker?: IDBDatabase }).sapilumeCacheBlocker = blocker;
            resolve();
          };
        };
      }),
  );

  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const owner = window as typeof window & { sapilumeCacheBlocker?: IDBDatabase };
    owner.sapilumeCacheBlocker?.close();
    delete owner.sapilumeCacheBlocker;
  });
  await navigateTo(page, '/');
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<number>((resolve, reject) => {
            const request = indexedDB.open('sapilume-display-cache');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const version = request.result.version;
              request.result.close();
              resolve(version);
            };
          }),
      ),
    )
    .toBe(5);
  await context.close();
});

test('the display cache validates the live descriptor and rejects a malformed cached value', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const responses: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => responses.push(new URL(response.url()).pathname));
  await openReadyControlCenter(page);
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();

  const replaceSourceCacheValue = (mode: 'valid' | 'malformed') =>
    page.evaluate(
      ({ mode }) =>
        new Promise<void>((resolve, reject) => {
          const request = indexedDB.open('sapilume-display-cache');
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const database = request.result;
            const transaction = database.transaction('records', 'readwrite');
            const store = transaction.objectStore('records');
            const records = store.getAll();
            records.onerror = () => reject(records.error);
            records.onsuccess = () => {
              const record = records.result.find((candidate) => candidate.key?.space === 'sources');
              if (record === undefined) {
                transaction.abort();
                reject(new Error('Sources display cache record was not created'));
                return;
              }
              record.value =
                mode === 'malformed'
                  ? { ...record.value, rows: 'CACHE_POISON' }
                  : {
                      ...record.value,
                      totalCount: 1,
                      rows: [
                        {
                          sourceId: 'cached-source',
                          sourceKind: 'FILE',
                          originAgentId: null,
                          latestRevisionId: 'cached-revision',
                          latestRevisionSeq: 1,
                          latestRevisionKind: 'FILE_IMPORTED',
                          displayName: 'Cached proof',
                          folderId: null,
                          folderPath: null,
                          organizationRevision: 1,
                          receivedAtMs: 1,
                          sourceGeneration: 1,
                          lifecycleState: 'ACTIVE',
                          evidenceSpanCount: 0,
                          referencedOperationCount: 0,
                          coverageState: 'WAITING',
                        },
                      ],
                    };
              record.byteSize = new TextEncoder().encode(JSON.stringify(record.value)).byteLength;
              store.put(record);
            };
            transaction.oncomplete = () => {
              database.close();
              resolve();
            };
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
          };
        }),
      { mode },
    );
  const delayNextSourceRead = () =>
    page.route(
      (url) => url.pathname === '/api/v1/sources',
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        await route.continue();
      },
      { times: 1 },
    );

  await navigateTo(page, '/');
  await replaceSourceCacheValue('valid');
  responses.length = 0;
  await delayNextSourceRead();
  await navigateTo(page, '/sources');
  await expect(page.getByText('Cached proof', { exact: true })).toBeVisible();
  expect(responses).toContain('/api/v1/session');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();

  await navigateTo(page, '/');
  await replaceSourceCacheValue('malformed');
  await delayNextSourceRead();
  await navigateTo(page, '/sources');
  await expect(
    page.getByRole('status').filter({
      hasText: 'Reading local projection…',
    }),
  ).toBeVisible();
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<boolean>((resolve, reject) => {
            const request = indexedDB.open('sapilume-display-cache');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const database = request.result;
              const records = database.transaction('records', 'readonly').objectStore('records').getAll();
              records.onerror = () => reject(records.error);
              records.onsuccess = () => {
                database.close();
                const source = records.result.find((record) => record.key?.space === 'sources');
                resolve(Array.isArray(source?.value?.rows));
              };
            };
          }),
      ),
    )
    .toBe(true);
  await context.close();
});
