import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendGapMarker } from '../../apps/codex-connector/src/diagnostics.js';
import {
  expectInspectorGeometry,
  expectFixedGardenHeroLines,
  expectLayoutIntegrity,
  expectResponsiveColumns,
} from './layout-audit';
import { routeFetchViaPage } from './browser-fetch';

let dataDir: string;
let canonicalUrl: string;
let credentialSocketPath: string;
let credentialBroker: ChildProcess | null = null;
let coreProcess: ChildProcess | null = null;

const credentialBrokerScript = fileURLToPath(
  new URL('./credential-broker.mjs', import.meta.url),
);
const commandWorkerScript = fileURLToPath(new URL('./command-worker.mjs', import.meta.url));

interface ProcessMessage {
  type: string;
  canonicalUrl?: string;
  url?: string;
  error?: { code?: string; message: string };
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createTcpServer();
    server.listen(0, '127.0.0.1', () => {
      const free = (server.address() as AddressInfo).port;
      server.close(() => resolvePort(free));
    });
    server.on('error', reject);
  });
}

async function startCoreInstance(explicitPort?: number): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      commandWorkerScript,
      'core',
      dataDir,
      credentialSocketPath,
      ...(explicitPort === undefined ? [] : [String(explicitPort)]),
    ],
    {
      env: { ...process.env, SAPILUME_NO_AUTO_OPEN: '1' },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    },
  );
  coreProcess = child;
  const result = await waitForProcessMessage(child, 'core-ready', ['browser-open']);
  if (result.canonicalUrl === undefined) {
    throw new Error('Core command process did not return the canonical URL');
  }
  canonicalUrl = result.canonicalUrl;
}

function waitForProcessMessage(
  child: ChildProcess,
  expectedType: string,
  forbiddenTypes: string[] = [],
): Promise<ProcessMessage> {
  return new Promise((resolveMessage, rejectMessage) => {
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onMessage = (rawMessage: unknown) => {
      const message = rawMessage as ProcessMessage;
      if (message.type === 'fatal') {
        cleanup();
        rejectMessage(
          new Error(
            `${message.error?.code ?? 'E2E_COMMAND_FAILED'}: ${message.error?.message ?? 'unknown error'}`,
          ),
        );
      } else if (forbiddenTypes.includes(message.type)) {
        cleanup();
        rejectMessage(new Error(`unexpected ${message.type} from command process`));
      } else if (message.type === expectedType) {
        cleanup();
        resolveMessage(message);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      rejectMessage(error);
    };
    const onExit = (code: number | null) => {
      cleanup();
      rejectMessage(new Error(`command process exited before ${expectedType}: ${code ?? 'signal'}`));
    };
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

async function stopCoreInstance(): Promise<void> {
  const child = coreProcess;
  if (child === null) {
    return;
  }
  coreProcess = null;
  const stopped = waitForProcessMessage(child, 'core-stopped');
  const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  child.send?.({ type: 'stop' });
  await stopped;
  await exited;
}

async function openControlCenter(
  page: Page,
  initialPath: '/' | '/sources' | '/workshop' | '/hive' | '/agents' | '/data-privacy' | '/settings' | '/system' = '/',
): Promise<void> {
  const child = spawn(
    process.execPath,
    [commandWorkerScript, 'open', dataDir, credentialSocketPath],
    {
      env: { ...process.env, SAPILUME_NO_AUTO_OPEN: '1' },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    },
  );
  const opened = await new Promise<{ canonicalUrl: string; openedUrl: string }>(
    (resolveOpen, rejectOpen) => {
      let adapterUrl: string | null = null;
      const cleanup = () => {
        child.off('message', onMessage);
        child.off('error', onError);
        child.off('exit', onExit);
      };
      const onMessage = (rawMessage: unknown) => {
        const message = rawMessage as ProcessMessage;
        if (message.type === 'browser-open') {
          if (adapterUrl !== null || message.url === undefined) {
            cleanup();
            rejectOpen(new Error('Fake OS adapter emitted an invalid or duplicate open action'));
            return;
          }
          adapterUrl = message.url;
        } else if (message.type === 'launcher-done') {
          if (adapterUrl === null || message.canonicalUrl === undefined) {
            cleanup();
            rejectOpen(new Error('launcher completed without a Fake OS adapter open action'));
            return;
          }
          cleanup();
          resolveOpen({ canonicalUrl: message.canonicalUrl, openedUrl: adapterUrl });
        } else if (message.type === 'fatal') {
          cleanup();
          rejectOpen(
            new Error(
              `${message.error?.code ?? 'E2E_LAUNCHER_FAILED'}: ${message.error?.message ?? 'unknown error'}`,
            ),
          );
        }
      };
      const onError = (error: Error) => {
        cleanup();
        rejectOpen(error);
      };
      const onExit = (code: number | null) => {
        cleanup();
        rejectOpen(new Error(`launcher process exited before completion: ${code ?? 'signal'}`));
      };
      child.on('message', onMessage);
      child.once('error', onError);
      child.once('exit', onExit);
    });
  expect(opened.canonicalUrl).toBe(canonicalUrl);
  const initialUrl = new URL(opened.openedUrl);
  initialUrl.pathname = initialPath;
  await page.goto(initialUrl.href);
  await expect(page).toHaveURL(new URL(initialPath, canonicalUrl).href);
}

async function htmlLang(page: Page): Promise<string> {
  return page.locator('html').getAttribute('lang').then((value) => value ?? '');
}

async function expectNoSeriousAccessibilityViolations(page: Page, label: string): Promise<void> {
  // Axe samples computed contrast at one animation frame. Settle the finite
  // route transition first; motion timing is asserted independently.
  await page.locator('[data-page-stack]').evaluate(async (element) => {
    await Promise.all(
      element.getAnimations().map((animation) => animation.finished.catch(() => undefined)),
    );
  });
  const result = await new AxeBuilder({ page }).analyze();
  const violations = result.violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => ({
        target: node.target,
        html: node.html,
        failureSummary: node.failureSummary,
      })),
    }));
  expect(violations, label).toEqual([]);
}

async function navigateTo(page: Page, path: '/' | '/sources' | '/workshop' | '/hive' | '/agents' | '/data-privacy' | '/settings' | '/system') {
  await page.locator(`nav a[href="${path}"]`).click();
  await expect(page).toHaveURL(new URL(path, canonicalUrl).href);
}

const LAYOUT_ROUTES = [
  { path: '/', heading: { en: 'Lumen Garden', zh: '晨光花园' } },
  { path: '/agents', heading: { en: 'Agents', zh: 'Agent 接入' } },
  { path: '/data-privacy', heading: { en: 'Data & privacy', zh: '数据与隐私' } },
  { path: '/settings', heading: { en: 'Settings', zh: '系统设置' } },
  {
    path: '/system',
    heading: {
      en: 'See the garden—and the health of its roots.',
      zh: '看见花园，也看见根系健康。',
    },
  },
] as const;

async function setInterfaceConfiguration(
  page: Page,
  locale: 'en' | 'zh',
  theme: 'system' | 'dawn' | 'moon',
  textScale: '100' | '125',
  motion: 'system' | 'full' | 'reduced',
): Promise<void> {
  await navigateTo(page, '/settings');
  if ((await htmlLang(page)) !== locale) {
    await page.getByRole('button', { name: locale === 'en' ? 'English' : '中文', exact: true }).click();
  }
  const names = locale === 'en'
    ? { theme: 'Theme', motion: 'Motion', text: 'Text size' }
    : { theme: '主题', motion: '动态效果', text: '界面字号' };
  await page.getByRole('combobox', { name: names.theme, exact: true }).selectOption(theme);
  await page.getByRole('combobox', { name: names.motion, exact: true }).selectOption(motion);
  await page.getByRole('combobox', { name: names.text, exact: true }).selectOption(textScale);
  await expect(page.locator('html')).toHaveAttribute('data-text-scale', textScale);
}

async function openReadyControlCenter(page: Page, locale: 'en' | 'zh' = 'en'): Promise<void> {
  await openControlCenter(page);
  const bookmarkContinue = page.getByRole('button', {
    name: '我知道了，继续 / Got it, continue',
    exact: true,
  });
  const readyHeading = page.locator('[data-garden-hero]');
  await expect(bookmarkContinue).toBeVisible();
  await page.getByRole('button', { name: locale === 'en' ? 'English' : '中文', exact: true }).click();
  await bookmarkContinue.click();
  await page
    .getByRole('button', {
      name: locale === 'en' ? 'Finish and open the Control Center' : '完成，进入总控中心',
      exact: true,
    })
    .click();
  await expect(readyHeading).toBeVisible();
}

async function expectGardenHealthy(page: Page): Promise<void> {
  await expect(
    page.getByRole('region', { name: 'System health: Healthy', exact: true }),
  ).toBeVisible();
}

test.beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-e2e-'));
  credentialSocketPath = join(dataDir, 'credential.sock');
  credentialBroker = spawn(process.execPath, [credentialBrokerScript, credentialSocketPath], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await waitForProcessMessage(credentialBroker, 'credential-broker-ready');
  await startCoreInstance(await freePort());
});

test.afterEach(async () => {
  await stopCoreInstance();
  if (credentialBroker !== null) {
    const broker = credentialBroker;
    credentialBroker = null;
    const exited = new Promise<void>((resolveExit) => broker.once('exit', () => resolveExit()));
    broker.send?.({ type: 'shutdown' });
    await exited;
  }
  rmSync(dataDir, { recursive: true, force: true });
});

test('a direct Control Center address names a missing session instead of falsely blaming Core', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();

  await page.goto(canonicalUrl);

  await expect(
    page.getByText(
      'This Control Center session is missing or no longer valid. Core may still be running. Reopen the Control Center from Sapilume to create a new session.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText('Cannot reach the Sapilume local service. Make sure core is running, then reload.'),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reload page', exact: true })).toHaveCount(0);
  await context.close();
});

test('first visit exposes and persists language choices from the bookmark step', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openControlCenter(page);

  await expect(
    page.getByText('建议将此 Sapilume 本机地址添加到浏览器收藏夹，便于以后打开总控中心。'),
  ).toBeVisible();
  await expect(
    page.getByText(
      'We recommend bookmarking this local Sapilume address so you can reopen the Control Center easily.',
    ),
  ).toBeVisible();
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
  const storedSession = await page.evaluate(() =>
    localStorage.getItem('sapilume.web-session.v1'),
  );
  expect(storedSession).toMatch(/^[^.]+\.[^.]+$/);
  expect(
    await page.evaluate(() => sessionStorage.getItem('sapilume.web-session.v1')),
  ).toBeNull();

  // The document CSP blocks same-host/different-port requests outright. A
  // second page navigated to the attacker origin shares the browser's Cookie
  // jar while bypassing the document CSP, so its same-origin fetch separately
  // proves that no ambient Sapilume credential would cross the port boundary.
  // (Node-side request replay cannot resolve *.localhost on macOS; the
  // browser resolves it natively.) The product transport's no-arbitrary-URL
  // interface is covered by ControlCenterClient tests.
  const attackerPort = await freePort();
  let resolveHeaders: (headers: Record<string, string | string[] | undefined>) => void = () => {};
  const receivedHeaders = new Promise<Record<string, string | string[] | undefined>>(
    (resolve) => {
      resolveHeaders = resolve;
    },
  );
  const attacker = createHttpServer((request, response) => {
    resolveHeaders(request.headers);
    response.writeHead(200, {
      'access-control-allow-origin': new URL(canonicalUrl).origin,
      'content-type': 'text/plain',
    });
    response.end('ok');
  });
  await new Promise<void>((resolve) => attacker.listen(attackerPort, '127.0.0.1', resolve));
  try {
    const attackerUrl = new URL(canonicalUrl);
    attackerUrl.port = String(attackerPort);
    attackerUrl.pathname = '/probe';
    await expect(
      page.evaluate((url) => fetch(url).then((response) => response.text()), attackerUrl.href),
    ).rejects.toThrow('Failed to fetch');
    const attackerPage = await context.newPage();
    try {
      await attackerPage.goto(attackerUrl.origin);
      const probed = await attackerPage.evaluate(() =>
        fetch('/probe').then((response) => response.text()),
      );
      expect(probed).toBe('ok');
    } finally {
      await attackerPage.close();
    }
    const headers = await receivedHeaders;
    expect(headers['cookie']).toBeUndefined();
    expect(headers['x-sapilume-web-session']).toBeUndefined();
  } finally {
    await new Promise<void>((resolve) => attacker.close(() => resolve()));
  }

  await page
    .getByRole('button', { name: '我知道了，继续 / Got it, continue', exact: true })
    .click();
  await expect(page.getByText('Choose your language')).toBeVisible();

  await page.reload();
  await expect(page.getByText('Choose your language')).toBeVisible();

  await page
    .getByRole('button', { name: 'Finish and open the Control Center', exact: true })
    .click();
  await expectGardenHealthy(page);
  await navigateTo(page, '/settings');
  await expect(page.getByText(canonicalUrl)).toBeVisible();
  expect(await htmlLang(page)).toBe('en');
  await context.close();
});

test('a fresh browser uses persisted locale, and confirmed language changes survive reload', async ({
  browser,
}: {
  browser: Browser;
}) => {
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

test('formal routes support deep links, refresh and browser history', async ({
  browser,
}: {
  browser: Browser;
}) => {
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
  await expect(
    page.getByRole('heading', { name: 'See the garden—and the health of its roots.', exact: true }),
  ).toBeVisible();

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

test('the three reading surfaces of the cognition space use real routes and native IndexedDB display cache', async ({
  browser,
}: {
  browser: Browser;
}) => {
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

  await expect.poll(() => page.evaluate(async () => new Promise<boolean>((resolve, reject) => {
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
        resolve(records.result.length >= 3 && records.result.every((record) =>
          typeof record.cacheKey === 'string' &&
          Number.isInteger(record.key?.generation) &&
          Number.isInteger(record.byteSize) &&
          record.expiresAtMs > record.storedAtMs &&
          !('projectId' in record.key),
        ));
      };
    };
  }))).toBe(true);
  await context.close();
});

test('Sources reports network, authorization, server and schema failures and recovers on a real reread', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);

  const failures: Array<(route: import('@playwright/test').Route) => Promise<void>> = [
    (route) => route.abort('failed'),
    (route) => route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'WEB_SESSION_INVALID' } }),
    }),
    (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'SOURCE_READ_FAILED' } }),
    }),
    (route) => route.fulfill({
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

test('global search exposes projection failure instead of presenting stale results as current', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await page.route((url) => url.pathname === '/api/v1/search', async (route) => {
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
  }, { times: 1 });

  await page.getByRole('searchbox', { name: 'Global search' }).fill('missing');
  await expect(page.getByRole('alert')).toContainText(
    'Search indexes have failed and displayed results may be stale',
  );
  await context.close();
});

test('the display cache recovers after a future external version without using old records', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();

  await page.evaluate(() => new Promise<void>((resolve, reject) => {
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
        upgrade.result.close();
        resolve();
      };
    };
  }));

  await navigateTo(page, '/');
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(async () => new Promise<boolean>((resolve, reject) => {
    const request = indexedDB.open('sapilume-display-cache');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const recovered = database.version === 3
        && database.objectStoreNames.contains('records')
        && database.objectStoreNames.contains('latest');
      database.close();
      resolve(recovered);
    };
  }))).toBe(true);
  await context.close();
});

test('a blocked display-cache upgrade falls through to the network and later recovers', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  await navigateTo(page, '/');

  await page.evaluate(() => new Promise<void>((resolve, reject) => {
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
  }));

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
  await expect.poll(() => page.evaluate(() => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('sapilume-display-cache');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const version = request.result.version;
      request.result.close();
      resolve(version);
    };
  }))).toBe(3);
  await context.close();
});

test('the display cache validates the live descriptor and rejects a malformed cached value', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const responses: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => responses.push(new URL(response.url()).pathname));
  await openReadyControlCenter(page);
  await navigateTo(page, '/sources');
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();

  const replaceSourceCacheValue = (mode: 'valid' | 'malformed') => page.evaluate(
    ({ mode }) => new Promise<void>((resolve, reject) => {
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
          record.value = mode === 'malformed'
            ? { ...record.value, rows: 'CACHE_POISON' }
            : {
              ...record.value,
              totalCount: 1,
              rows: [{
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
              }],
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
  const delayNextSourceRead = () => page.route(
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
  await expect(page.getByRole('status').filter({
    hasText: 'Reading local projection…',
  })).toBeVisible();
  await expect(page.getByText('The global cognition space has no sources yet.', { exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
  await expect.poll(() => page.evaluate(() => new Promise<boolean>((resolve, reject) => {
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
  }))).toBe(true);
  await context.close();
});

test('Garden does not prefetch the three cognition reading surfaces', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  const reads: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (['/api/v1/sources', '/api/v1/cognition-operations', '/api/v1/cognitions', '/api/v1/cognition-hive/tiles'].includes(path)) {
      reads.push(path);
    }
  });
  await openReadyControlCenter(page);
  await expect(page.locator('[data-garden-hero]')).toBeVisible();
  expect(reads).toEqual([]);
  await context.close();
});

test('representative pages, Inspector and restore Dialog have no serious accessibility violations', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await page.setViewportSize({ width: 1440, height: 1000 });

  await expect(page.locator('[data-garden-hero]')).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page, 'Garden');
  const managementPages = [
    ['/sources', 'Sources'],
    ['/workshop', 'Cognition Workshop'],
    ['/hive', 'Cognition Hive'],
    ['/agents', 'Agents'],
    ['/data-privacy', 'Data & privacy'],
    ['/settings', 'Settings'],
    ['/system', 'See the garden—and the health of its roots.'],
  ] as const;
  for (const [path, heading] of managementPages) {
    await navigateTo(page, path);
    await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
    await expectNoSeriousAccessibilityViolations(page, path);
  }

  await navigateTo(page, '/agents');
  await page.getByRole('button', { name: 'View details', exact: true }).first().click();
  await expect(page.getByRole('dialog', { name: 'Codex details' })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page, 'Agent Inspector');
  await page.keyboard.press('Escape');

  await navigateTo(page, '/data-privacy');
  await page.getByRole('textbox', { name: 'Backup file path (.sapbk)' }).fill('/tmp/missing.sapbk');
  await page.getByRole('button', { name: 'Restore from backup', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Confirm backup restore' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close dialog' })).toBeFocused();
  await expectNoSeriousAccessibilityViolations(page, 'Restore Dialog');
  await page.getByRole('button', { name: 'Close dialog' }).click();
  await context.close();
});

test('Garden stays honest while browser-only appearance preferences persist', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);

  await expect(page.getByText('Morning has arrived; cognition', { exact: true })).toBeVisible();
  await expect(page.getByText('grows in measured order.', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Cognition growth', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Formation stays traceable', { exact: true })).toBeVisible();
  await expect(page.locator('canvas[data-garden-canvas]')).toBeVisible();
  await expect(page.locator('[data-canvas-enhanced="true"]')).toHaveCount(1);
  await expect(page.locator('nav a[href="/sources"]')).toHaveCount(1);
  await expect(page.locator('nav a[href="/workshop"]')).toHaveCount(1);
  await expect(page.locator('nav a[href="/hive"]')).toHaveCount(1);

  await page.getByRole('button', { name: 'Theme', exact: true }).click();
  await expect(page.locator('[data-garden-hero]')).toBeVisible();
  await expect(page).toHaveURL(canonicalUrl);

  await navigateTo(page, '/settings');
  await page.getByRole('combobox', { name: 'Theme', exact: true }).selectOption('moon');
  await page.getByRole('combobox', { name: 'Motion', exact: true }).selectOption('reduced');
  await page.getByRole('combobox', { name: 'Text size', exact: true }).selectOption('125');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  await expect(page.locator('html')).toHaveAttribute('data-text-scale', '125');

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  await expect(page.locator('html')).toHaveAttribute('data-text-scale', '125');
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('sapilume.ui-preferences.v1') ?? '{}')),
  ).toEqual({
    themePreference: 'moon',
    reduceMotion: 'reduced',
    textScale: '125',
  });

  await page.setViewportSize({ width: 1024, height: 900 });
  await navigateTo(page, '/');
  await expect(page.getByText('Dreams recede; the mind', { exact: true })).toBeVisible();
  await expect(page.getByText('quietly takes shape.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );

  await navigateTo(page, '/settings');
  await page.getByRole('combobox', { name: 'Theme', exact: true }).selectOption('dawn');
  await navigateTo(page, '/');
  await expect(page.getByText('Morning has arrived; cognition', { exact: true })).toBeVisible();
  await expect(page.getByText('grows in measured order.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(await htmlLang(page)).toBe('en');
  await context.close();
});

test('opening a second tab does not invalidate the first tab CSRF token', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const first = await context.newPage();
  await openReadyControlCenter(first);
  await expectGardenHealthy(first);

  const second = await context.newPage();
  await second.goto(canonicalUrl);
  await expectGardenHealthy(second);

  await navigateTo(first, '/settings');
  await navigateTo(second, '/settings');
  await first.getByRole('button', { name: '中文', exact: true }).click();
  await expect(first.getByRole('heading', { name: '系统设置', exact: true })).toBeVisible();

  await second.getByRole('button', { name: 'English', exact: true }).click();
  await first.reload();
  await expect(first.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await context.close();
});

test('a rejected language command does not create an optimistic local state', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await expectGardenHealthy(page);

  await navigateTo(page, '/settings');

  await page.route('**/api/v1/user-control/locale', async (route) => {
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'CSRF_TOKEN_MISMATCH' } }),
    });
  });
  await page.getByRole('button', { name: '中文', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  expect(await htmlLang(page)).toBe('en');
  await expect(
    page.getByRole('region', { name: 'Interface language' }).getByRole('alert'),
  ).toContainText('The change was not saved');
  await context.close();
});

test('an Agent command failure stays with the exact card and action area', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/agents');
  await page.route('**/api/v1/user-control/agents/preference', async (route) => {
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'AGENT_PREFERENCE_CONFLICT' } }),
    });
  });

  const codexCard = page.getByRole('listitem').filter({ hasText: 'Codex' }).first();
  await codexCard.getByRole('button', { name: 'Disable', exact: true }).click();

  await expect(codexCard.getByText('Enabled', { exact: true })).toBeVisible();
  await expect(codexCard.getByRole('alert')).toContainText('AGENT_PREFERENCE_CONFLICT');
  await expect(page.locator('main > [role="alert"]')).toHaveCount(0);
  await context.close();
});

test('rerun state, stable address and language survive a core restart', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'zh-CN' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await expectGardenHealthy(page);

  await navigateTo(page, '/settings');

  await page
    .getByRole('button', { name: 'Run first-time setup again', exact: true })
    .click();
  await expect(
    page.getByRole('button', {
      name: '我知道了，继续 / Got it, continue',
      exact: true,
    }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole('button', {
      name: '我知道了，继续 / Got it, continue',
      exact: true,
    }),
  ).toBeVisible();

  const addressBeforeRestart = canonicalUrl;
  await stopCoreInstance();
  await startCoreInstance();
  expect(canonicalUrl).toBe(addressBeforeRestart);

  await page.reload();
  await expect(
    page.getByRole('button', {
      name: '我知道了，继续 / Got it, continue',
      exact: true,
    }),
  ).toBeVisible();
  expect(page.url()).toBe(canonicalUrl);
  expect(await htmlLang(page)).toBe('en');

  await page
    .getByRole('button', { name: '我知道了，继续 / Got it, continue', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Finish and open the Control Center', exact: true })
    .click();
  await expectGardenHealthy(page);
  await context.close();
});

test('the detected Codex is enabled by default and the toggle persists', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await expectGardenHealthy(page);
  await navigateTo(page, '/agents');

  // The worker runs the production read-only Codex probe. On the required
  // >=0.142.0 test host, first deployment enables the switch; only the plugin
  // mutation remains an isolated fixture.
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  await expect(page.getByText('Codex', { exact: true })).toBeVisible();
  await expect(page.getByText('Installed version')).toBeVisible();
  await expect(page.getByText('Enabled', { exact: true })).toBeVisible();
  await expect(page.getByText('Connecting · Waiting for the Sapilume Codex plugin')).toBeVisible();

  await page.getByRole('button', { name: 'Disable', exact: true }).click();
  await expect(page.getByText('Disabled', { exact: true })).toBeVisible();

  await page.reload();
  await expect(page.getByText('Disabled', { exact: true })).toBeVisible();

  await navigateTo(page, '/settings');
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await navigateTo(page, '/agents');
  await expect(page.getByText('已关闭接入', { exact: true })).toBeVisible();
  await expect(page.getByText('等待安装 Sapilume Codex 插件')).toBeVisible();
  await page.getByRole('button', { name: '开启接入', exact: true }).click();
  await expect(page.getByText('已开启接入', { exact: true })).toBeVisible();

  await navigateTo(page, '/settings');
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await navigateTo(page, '/agents');
  await expect(page.getByText('Enabled', { exact: true })).toBeVisible();
  await context.close();
});

test('needs attention, diagnostics and re-detect render and work', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await expectGardenHealthy(page);
  await navigateTo(page, '/system');

  await expect(page.getByRole('heading', {
    name: 'See the garden—and the health of its roots.',
    exact: true,
  })).toBeVisible();
  const healthGrid = page.locator('[data-health-grid]');
  await expect(healthGrid.locator('article')).toHaveCount(4);
  await expect(healthGrid.locator('article').nth(0)).toContainText('Local Core');
  await expect(healthGrid.locator('article').nth(1)).toContainText('Local database');
  await expect(healthGrid.locator('article').nth(2)).toContainText('Source & cognition index');
  await expect(healthGrid.locator('article').nth(3)).toContainText('Current runtime boundary');
  await expect(page.locator('[data-diagnostic-log]')).toContainText('cognition.index');
  await expect(page.locator('[data-future-note]')).toContainText('Evolution · Future capability');
  await expect(page.locator('[data-page-stack]')).toHaveCSS('animation-duration', '0.36s');
  await expect(page.locator('[data-page-stack]')).toHaveCSS(
    'animation-timing-function',
    'cubic-bezier(0.22, 0.82, 0.24, 1.08)',
  );

  const sessionResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/v1/diagnostics/recheck' && response.status() === 200,
  );
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  await sessionResponse;
  await expect(page.getByText('Checks complete; the latest Core state is loaded.')).toBeVisible();
  await page.route('**/api/v1/diagnostics/recheck', async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'DIAGNOSTICS_QUICK_CHECK_FAILED' } }),
    });
  });
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  await expect(
    page.getByText('Checks failed; the last Core-confirmed state is retained.'),
  ).toBeVisible();
  await expect(healthGrid.locator('article')).toHaveCount(4);
  await page.unroute('**/api/v1/diagnostics/recheck');

  await expect(
    page.getByRole('heading', { name: 'Needs attention', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Nothing needs your attention.')).toBeVisible();

  await expect(page.getByRole('region', { name: 'Diagnostics', exact: true })).toBeVisible();
  await expect(page.getByText('Core version')).toBeVisible();
  await expect(page.locator('[data-diagnostic-log]')).toContainText('background.work');

  await navigateTo(page, '/agents');
  await page.getByRole('button', { name: 'Re-detect', exact: true }).click();
  await expect(page.getByText('Codex', { exact: true })).toBeVisible();

  await navigateTo(page, '/settings');
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await navigateTo(page, '/system');
  await expect(page.getByRole('heading', { name: '需要处理', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '诊断', exact: true })).toBeVisible();
  await navigateTo(page, '/settings');
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await context.close();
});

test('Inspector keeps one URL, history and focus lifecycle across management pages', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/agents');

  const agentDetails = page.getByRole('button', { name: 'View details', exact: true }).first();
  await agentDetails.click();
  await expect(page).toHaveURL(/\/agents\?inspect=agent&agentId=/);
  const inspector = page.getByRole('dialog', { name: 'Codex details' });
  await expect(inspector).toBeVisible();
  await expect(inspector).toHaveCSS('animation-duration', '0.38s');
  await expect(inspector).toHaveCSS(
    'animation-timing-function',
    'cubic-bezier(0.2, 0.82, 0.22, 1)',
  );
  await expect(page.getByRole('button', { name: 'Close details' })).toBeFocused();
  await expect(inspector.getByText('Expected connection')).toBeVisible();
  await expect(inspector.getByText('Observed connection')).toBeVisible();

  await inspector.getByRole('button', { name: 'Theme', exact: true }).click();
  await expect(inspector).toBeVisible();
  await inspector.getByRole('button', { name: '中文', exact: true }).click();
  const chineseInspector = page.getByRole('dialog', { name: 'Codex 详情' });
  await expect(chineseInspector).toBeVisible();
  await chineseInspector.getByRole('button', { name: 'English', exact: true }).click();

  await page.keyboard.press('Shift+Tab');
  expect(
    await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null),
  ).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
  await expect(agentDetails).toBeFocused();

  await agentDetails.click();
  await page.goBack();
  await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
  await expect(inspector).toHaveCount(0);

  await page.getByRole('button', { name: 'Re-detect', exact: true }).click();
  await navigateTo(page, '/system');
  const activityDetails = page.getByRole('button', { name: 'View activity details' }).first();
  await activityDetails.click();
  await expect(page).toHaveURL(/\/system\?inspect=diagnostic-activity&activityId=/);
  await expect(page.getByRole('dialog', { name: 'Activity details' })).toBeVisible();
  await page.locator('[data-inspector-scrim]').click({ position: { x: 8, y: 8 } });
  await expect(page).toHaveURL(new URL('/system', canonicalUrl).href);
  await expect(activityDetails).toBeFocused();

  await page.goto(new URL('/system?inspect=needs-attention&issueId=missing', canonicalUrl).href);
  await expect(page.getByRole('dialog', { name: 'Details unavailable' })).toBeVisible();
  await expect(page.getByText('This item is no longer in the current Core snapshot.')).toBeVisible();
  await page.getByRole('button', { name: 'Close details' }).click();
  await expect(page).toHaveURL(new URL('/system', canonicalUrl).href);

  await setInterfaceConfiguration(page, 'en', 'dawn', '100', 'reduced');
  await navigateTo(page, '/agents');
  await expect(page.locator('[data-page-stack]')).toHaveCSS('animation-duration', '0.12s');
  await page.getByRole('button', { name: 'View details', exact: true }).first().click();
  const reducedInspector = page.getByRole('dialog', { name: 'Codex details' });
  await expect(reducedInspector).toHaveCSS('animation-duration', '0.12s');
  await expect(reducedInspector).toHaveCSS('animation-timing-function', 'ease-out');
  const reducedScrim = page.locator('[data-inspector-scrim]');
  await expect(reducedScrim).toHaveCSS('animation-name', /scrim-fade-in/);
  await expect(reducedScrim).toHaveCSS('animation-duration', '0.12s');
  await expect(reducedScrim).toHaveCSS('backdrop-filter', 'blur(4px)');
  expect(await reducedScrim.evaluate((element) => {
    const effect = element.getAnimations()[0]?.effect;
    if (!(effect instanceof KeyframeEffect)) return null;
    const metadata = new Set(['offset', 'computedOffset', 'easing', 'composite']);
    return effect.getKeyframes().map((frame) => ({
      animatedProperties: Object.keys(frame).filter((key) => !metadata.has(key)).sort(),
      opacity: frame.opacity,
    }));
  })).toEqual([
    { animatedProperties: ['opacity'], opacity: '0' },
    { animatedProperties: ['opacity'], opacity: '1' },
  ]);
  await reducedInspector.getByRole('button', { name: 'Close details' }).click();
  await context.close();
});

test('backup and restore round-trip through the Data & privacy section', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await expectGardenHealthy(page);

  // ConfigurationStore is non-security owner data, so the archive value is
  // restored instead of being reconciled from the current live database.
  await navigateTo(page, '/settings');
  const fileLimit = page.locator('[data-configuration-key="file.max_size_mib"]');
  await fileLimit.getByRole('spinbutton', { name: 'File import limit' }).fill('5');
  await fileLimit.getByRole('button', { name: 'Check & save', exact: true }).click();
  await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('5');

  await navigateTo(page, '/data-privacy');
  await page.getByRole('button', { name: 'Create backup', exact: true }).click();
  const createdPath = page.locator('code', { hasText: '.sapbk' });
  await expect(createdPath).toBeVisible();
  const backupPath = (await createdPath.textContent()) as string;

  // Diverge after the backup so the assertion proves owner state, not merely
  // successful archive decoding and publication.
  await navigateTo(page, '/settings');
  await fileLimit.getByRole('spinbutton', { name: 'File import limit' }).fill('7');
  await fileLimit.getByRole('button', { name: 'Check & save', exact: true }).click();
  await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('7');

  await navigateTo(page, '/data-privacy');
  await page.getByRole('textbox', { name: 'Backup file path (.sapbk)' }).fill(backupPath);
  await page.getByRole('button', { name: 'Restore from backup', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm restore', exact: true }).click();

  await expect(page.getByText('Restore complete.')).toBeVisible();
  await navigateTo(page, '/settings');
  await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('5');
  // The browser session survived the restore: a reload still reaches Core.
  await page.reload();
  await expect(fileLimit.getByRole('spinbutton', { name: 'File import limit' })).toHaveValue('5');
  await context.close();
});

test('Needs Attention UI reconciles dismiss through the typed network contract', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  // Node-side route.fetch cannot reach the canonical *.localhost host on
  // macOS (no wildcard localhost DNS) and Playwright rewrites the Host
  // header to the target URL, so the Core canonical Host guard rejects it.
  // Capture the real authenticated session payload from a browser reload
  // instead — the browser resolves the canonical host natively.
  const realSessionResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/v1/session' && response.status() === 200,
  );
  await page.reload();
  const realSession = (await (await realSessionResponse).json()) as Record<string, unknown>;
  let issueOpen = true;
  await page.route('**/api/v1/session', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...realSession,
        needsAttention: issueOpen
          ? [
              {
                issueId: 'ui-contract-issue',
                code: 'AGENT_REPROBE_FAILED',
                objectKey: 'codex',
                detail: 'The post-restore probe needs review.',
                updatedAtMs: 1_780_000_000_000,
              },
            ]
          : [],
      }),
    });
  });
  await page.route('**/api/v1/needs-attention/dismiss', async (route) => {
    issueOpen = false;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  await page.reload();
  const attentionLink = page.getByRole('link', { name: 'Needs attention · 1' });
  await expect(attentionLink).toBeVisible();
  await expectLayoutIntegrity(page, 'Needs Attention topbar entry');
  await attentionLink.click();
  await page.getByRole('button', { name: 'View details', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Agent re-detection failed after a restore' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();

  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Nothing needs your attention.')).toBeVisible();
  await expect(attentionLink).toHaveCount(0);
  await context.close();
});

test('a real connector gap flows through Core dismiss, refresh, Activity and Inspector', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  const addressBeforeRestart = canonicalUrl;

  await stopCoreInstance();
  expect(
    appendGapMarker(dataDir, {
      eventKind: 'USER_PROMPT_SUBMITTED',
      errorCode: 'CORE_UNREACHABLE',
    }),
  ).toBe(true);
  await startCoreInstance();
  expect(canonicalUrl).toBe(addressBeforeRestart);
  await page.reload();

  const attentionLink = page.getByRole('link', { name: 'Needs attention · 1' });
  await expect(attentionLink).toBeVisible();
  await attentionLink.click();
  await expect(
    page.getByText('Some conversation events could not be processed', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'View details', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Some conversation events could not be processed' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();

  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Nothing needs your attention.')).toBeVisible();
  await expect(attentionLink).toHaveCount(0);
  const activity = page.getByRole('listitem').filter({ hasText: 'dismissed' }).first();
  await expect(activity).toBeVisible();
  await activity.getByRole('button', { name: 'View activity details', exact: true }).click();
  const activityInspector = page.getByRole('dialog', { name: 'Activity details' });
  await expect(activityInspector).toBeVisible();
  await expect(activityInspector.getByText('NEEDS_ATTENTION_DISMISSED', { exact: true })).toBeVisible();
  await context.close();
});

test('Garden motion pauses while the page is hidden', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US', reducedMotion: 'no-preference' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  const gardenCanvas = page.locator('[data-garden-canvas]');
  await expect(page.locator('html')).toHaveAttribute('data-page-visibility', 'visible');
  await expect(gardenCanvas).toBeVisible();
  const visibleFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  await page.waitForTimeout(120);
  const nextVisibleFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  expect(nextVisibleFrame).not.toBe(visibleFrame);

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('html')).toHaveAttribute('data-page-visibility', 'hidden');
  await page.waitForTimeout(80);
  const hiddenFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  await page.waitForTimeout(120);
  const nextHiddenFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  expect(nextHiddenFrame).toBe(hiddenFrame);

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('html')).toHaveAttribute('data-page-visibility', 'visible');
  await page.waitForTimeout(120);
  const resumedFrame = await gardenCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  expect(resumedFrame).not.toBe(nextHiddenFrame);
  await context.close();
});

test('a direct Agents bootstrap keeps the route while consuming the one-time ticket', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const setupContext = await browser.newContext({ locale: 'en-US' });
  const setupPage = await setupContext.newPage();
  await openReadyControlCenter(setupPage);
  await setupContext.close();

  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openControlCenter(page, '/agents');

  await expect(page.getByRole('heading', { level: 1, name: 'Agents', exact: true })).toBeVisible();
  await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
  expect(new URL(page.url()).hash).toBe('');

  await navigateTo(page, '/settings');
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
  await page.goForward();
  await expect(page).toHaveURL(new URL('/settings', canonicalUrl).href);
  await context.close();
});

test('skip navigation reaches the real main landmark with the keyboard', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await expect(page.locator('[data-garden-hero]')).toBeVisible();

  await page.keyboard.press('Tab');
  const skipLink = page.getByRole('link', { name: 'Skip to main content', exact: true });
  await expect(skipLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('main#main-content')).toBeFocused();
  await context.close();
});

test('the stable address copy action writes the current canonical address', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: new URL(canonicalUrl).origin,
  });
  await navigateTo(page, '/settings');

  await page.getByRole('button', { name: 'Copy address', exact: true }).click();
  await expect(page.getByText('Address copied.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(canonicalUrl);
  await context.close();
});

test('global routing and Agent state remain coherent across pages and a Core restart', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await expect(page.locator('[data-garden-hero]')).toBeVisible();
  await expect(page.getByText('Cognition space', { exact: true })).toBeVisible();
  await expect(page.getByText('Global', { exact: true })).toBeVisible();

  await navigateTo(page, '/agents');
  await page.getByRole('button', { name: 'Disable', exact: true }).click();
  await page.getByRole('button', { name: 'Re-detect', exact: true }).click();
  const details = page.getByRole('button', { name: 'View details', exact: true }).first();
  await details.click();
  await expect(page.getByRole('dialog', { name: 'Codex details' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(new URL('/agents', canonicalUrl).href);
  await page.reload();
  await expect(page.getByText('Disabled', { exact: true })).toBeVisible();

  await navigateTo(page, '/data-privacy');
  await expect(page.getByText('Off', { exact: true })).toHaveCount(5);
  await navigateTo(page, '/system');
  const activityDetails = page.getByRole('button', { name: 'View activity details' }).first();
  await activityDetails.click();
  await expect(page.getByRole('dialog', { name: 'Activity details' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(new URL('/system', canonicalUrl).href);
  await expect(page.getByRole('dialog', { name: 'Activity details' })).toHaveCount(0);

  const addressBeforeRestart = canonicalUrl;
  await stopCoreInstance();
  await startCoreInstance();
  expect(canonicalUrl).toBe(addressBeforeRestart);
  await page.reload();
  await expect(
    page.getByRole('heading', {
      level: 1,
      name: 'See the garden—and the health of its roots.',
      exact: true,
    }),
  ).toBeVisible();

  await navigateTo(page, '/');
  await expect(page.locator('[data-garden-hero]')).toBeVisible();
  await expect(page.getByText('Cognition space', { exact: true })).toBeVisible();
  await expect(page.getByText('Global', { exact: true })).toBeVisible();
  await navigateTo(page, '/agents');
  await expect(page.getByText('Disabled', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Enable', exact: true }).click();
  await context.close();
});

test('desktop layout matrix stays intact across widths, languages and themes', async ({
  browser,
}: {
  browser: Browser;
}, testInfo) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  const widths = [1024, 1280, 1440, 1512, 1728, 1920] as const;
  const configurations = [
    { locale: 'en', theme: 'dawn' },
    { locale: 'zh', theme: 'dawn' },
    { locale: 'en', theme: 'moon' },
    { locale: 'zh', theme: 'moon' },
  ] as const;

  for (const [configurationIndex, configuration] of configurations.entries()) {
    await setInterfaceConfiguration(
      page,
      configuration.locale,
      configuration.theme,
      '100',
      'system',
    );
    await expect(page.locator('html')).toHaveAttribute('data-theme', configuration.theme);

    for (const width of widths) {
      await page.setViewportSize({ width, height: 1000 });
      for (const route of LAYOUT_ROUTES) {
        await navigateTo(page, route.path);
        await expect(route.path === '/'
          ? page.locator('[data-garden-hero]')
          : page.getByRole('heading', {
              name: route.heading[configuration.locale],
              exact: true,
            })).toBeVisible();
        const stateLabel = `${width}/${configuration.locale}/${configuration.theme}${route.path}`;
        await expectLayoutIntegrity(page, stateLabel);
        if (route.path === '/') {
          await expectFixedGardenHeroLines(page, stateLabel);
        }
        if (route.path === '/' && (width === 1024 || width === 1440 || width === 1920)) {
          // Evidence only: these images are reviewed manually and are not
          // auto-approved visual snapshots.
          const screenshotName = `Garden-${width}-${configuration.locale}-${configuration.theme}.png`;
          const screenshotPath = testInfo.outputPath(screenshotName);
          await page.screenshot({ path: screenshotPath, fullPage: true });
          await testInfo.attach(screenshotName, { path: screenshotPath, contentType: 'image/png' });
        }
        if (configurationIndex === 0) {
          await expectResponsiveColumns(
            page,
            route.path,
            route.path === '/'
              ? width <= 1280
              : route.path === '/system'
                ? false
                : width < 1200,
          );
        }
      }

      if (configurationIndex === 0 && (width === 1024 || width === 1920)) {
        await navigateTo(page, '/agents');
        await page.getByRole('button', { name: 'View details', exact: true }).first().click();
        await expect(page.getByRole('dialog', { name: 'Codex details' })).toBeVisible();
        await expectInspectorGeometry(page, `${width}px`);
        await expectLayoutIntegrity(page, `${width}px Inspector`);
        await page.keyboard.press('Escape');
      }

      if (configurationIndex === 0 && width === 1440) {
        for (const route of [
          { path: '/sources', heading: 'Sources', artifact: 'Sources' },
          { path: '/workshop', heading: 'Cognition Workshop', artifact: 'Workshop' },
          { path: '/hive', heading: 'Cognition Hive', artifact: 'Hive' },
        ] as const) {
          await navigateTo(page, route.path);
          await expect(page.getByRole('heading', { level: 1, name: route.heading, exact: true })).toBeVisible();
          await expectLayoutIntegrity(page, `1440/en/dawn${route.path}`);
          const screenshotName = `${route.artifact}-1440-en-dawn.png`;
          const screenshotPath = testInfo.outputPath(screenshotName);
          await page.screenshot({ path: screenshotPath, fullPage: true });
          await testInfo.attach(screenshotName, { path: screenshotPath, contentType: 'image/png' });
        }
      }
    }
  }

  await setInterfaceConfiguration(page, 'en', 'system', '100', 'system');
  await context.close();
});

test('125% text, system preferences and a 150% effective viewport survive reload and Core restart', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({
    locale: 'en-US',
    colorScheme: 'dark',
    reducedMotion: 'reduce',
    // A 1440px desktop viewport at 150% browser zoom exposes about 960 CSS px.
    viewport: { width: 960, height: 900 },
    deviceScaleFactor: 1.5,
  });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await setInterfaceConfiguration(page, 'en', 'system', '100', 'system');

  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1.5);
  expect(await page.evaluate(() => window.innerWidth)).toBe(960);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  await page.getByRole('combobox', { name: 'Motion', exact: true }).selectOption('full');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'full');
  await page.getByRole('combobox', { name: 'Motion', exact: true }).selectOption('system');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  for (const route of LAYOUT_ROUTES) {
    await navigateTo(page, route.path);
    await expect(route.path === '/'
      ? page.locator('[data-garden-hero]')
      : page.getByRole('heading', { name: route.heading.en, exact: true })).toBeVisible();
    await expectLayoutIntegrity(page, `150% scale ${route.path}`);
    if (route.path === '/') {
      await expectFixedGardenHeroLines(page, '150% effective viewport');
    }
    await expect(page.locator('[data-page-stack]')).toHaveCSS('animation-duration', '0.12s');
  }

  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dawn');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'full');

  await setInterfaceConfiguration(page, 'en', 'moon', '125', 'reduced');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  await expect(page.locator('html')).toHaveAttribute('data-text-scale', '125');
  for (const route of LAYOUT_ROUTES) {
    await navigateTo(page, route.path);
    await expect(route.path === '/'
      ? page.locator('[data-garden-hero]')
      : page.getByRole('heading', { name: route.heading.en, exact: true })).toBeVisible();
    await expectLayoutIntegrity(page, `150% effective viewport + 125% text ${route.path}`);
    if (route.path === '/') {
      await expectFixedGardenHeroLines(page, '150% effective viewport + 125% text');
    }
  }
  await navigateTo(page, '/settings');

  const addressBeforeRestart = canonicalUrl;
  await stopCoreInstance();
  await startCoreInstance();
  expect(canonicalUrl).toBe(addressBeforeRestart);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'moon');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  await expect(page.locator('html')).toHaveAttribute('data-text-scale', '125');
  await expectLayoutIntegrity(page, '125% text after Core restart');
  await context.close();
});

test('Chrome at a real 150% browser zoom keeps every F0 route readable', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'sapilume-browser-zoom-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: true,
    locale: 'en-US',
    viewport: { width: 1440, height: 900 },
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto('chrome://settings/appearance');
    const browserZoom = page.getByRole('combobox').filter({
      has: page.getByRole('option', { name: '150%', exact: true }),
    });
    await browserZoom.selectOption({ label: '150%' });

    await openReadyControlCenter(page);
    expect(
      await page.evaluate(() => ({
        innerWidth: window.innerWidth,
        outerWidth: window.outerWidth,
        devicePixelRatio: window.devicePixelRatio,
        visualScale: window.visualViewport?.scale,
      })),
    ).toEqual({
      innerWidth: 960,
      outerWidth: 1440,
      devicePixelRatio: 1.5,
      visualScale: 1,
    });

    for (const route of LAYOUT_ROUTES) {
      await navigateTo(page, route.path);
      await expect(route.path === '/'
        ? page.locator('[data-garden-hero]')
        : page.getByRole('heading', { name: route.heading.en, exact: true })).toBeVisible();
      await expectLayoutIntegrity(page, `real browser 150% ${route.path}`);
      if (route.path === '/') {
        await expectFixedGardenHeroLines(page, 'real browser 150%');
      }
    }
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
