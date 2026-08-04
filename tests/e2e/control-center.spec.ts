import { expect, test, type Browser, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const coreMain = join(repoRoot, 'apps', 'core', 'dist', 'main.js');

let dataDir: string;
let port: number;
let core: ChildProcess | null = null;
let canonicalUrl: string;
let fakeOpenBin: string;
let unexpectedOpenMarker: string;

interface RuntimeDescriptor {
  port: number;
  canonicalUrl: string;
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

async function startCoreProcess(): Promise<void> {
  core = spawn('node', [coreMain, 'serve', '--data-dir', dataDir, '--port', String(port)], {
    env: {
      ...process.env,
      PATH: `${fakeOpenBin}:${process.env['PATH'] ?? ''}`,
      SAPILUME_E2E_OPEN_MARKER: unexpectedOpenMarker,
      SAPILUME_NO_AUTO_OPEN: '1',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  core.on('error', (error) => console.log('core spawn error:', error));
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) {
        const runtime = JSON.parse(
          readFileSync(join(dataDir, 'control-center.runtime.json'), 'utf8'),
        ) as RuntimeDescriptor;
        canonicalUrl = runtime.canonicalUrl;
        return;
      }
    } catch {
      // core not up yet
    }
    if (Date.now() > deadline) {
      throw new Error('core did not become healthy in time');
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

function requestOpenUrl(): Promise<string> {
  const credential = readFileSync(join(dataDir, 'control-center.bootstrap'), 'utf8').trim();
  const canonical = new URL(canonicalUrl);
  return new Promise((resolveOpenUrl, reject) => {
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/v1/session/open-ticket',
        method: 'POST',
        headers: {
          host: canonical.host,
          'x-sapilume-bootstrap': credential,
          'content-length': '0',
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`open ticket failed: ${response.statusCode ?? 0}`));
            return;
          }
          resolveOpenUrl(
            (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { openUrl: string }).openUrl,
          );
        });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

async function openControlCenter(page: Page): Promise<void> {
  await page.goto(await requestOpenUrl());
  await expect(page).toHaveURL(baseUrl());
}

async function stopCoreProcess(): Promise<void> {
  if (!core) {
    return;
  }
  const proc = core;
  core = null;
  await new Promise<void>((done) => {
    proc.once('exit', () => done());
    proc.kill('SIGTERM');
    setTimeout(() => {
      proc.kill('SIGKILL');
      done();
    }, 3_000);
  });
}

test.beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-e2e-'));
  fakeOpenBin = join(dataDir, 'fake-bin');
  unexpectedOpenMarker = join(dataDir, 'unexpected-browser-open');
  mkdirSync(fakeOpenBin);
  const fakeOpen = join(fakeOpenBin, 'open');
  writeFileSync(fakeOpen, '#!/bin/sh\n: > "$SAPILUME_E2E_OPEN_MARKER"\n');
  chmodSync(fakeOpen, 0o755);
  port = await freePort();
  await startCoreProcess();
});

test.afterAll(async () => {
  await stopCoreProcess();
  rmSync(dataDir, { recursive: true, force: true });
});

test.describe.configure({ mode: 'serial' });

function baseUrl(): string {
  return canonicalUrl;
}

test('first visit shows the bilingual bookmark suggestion and finishes onboarding', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'zh-CN' });
  const page: Page = await context.newPage();
  await openControlCenter(page);

  expect(existsSync(unexpectedOpenMarker)).toBe(false);

  // The first confirmation always shows both languages at once.
  await expect(
    page.getByText('建议将此 Sapilume 本机地址添加到浏览器收藏夹，便于以后打开总控中心。'),
  ).toBeVisible();
  await expect(
    page.getByText(
      'We recommend bookmarking this local Sapilume address so you can reopen the Control Center easily.',
    ),
  ).toBeVisible();

  // The language switch is visible from the very first page.
  await expect(page.getByRole('button', { name: 'English', exact: true })).toBeVisible();

  // The bookmarkable URL carries no session, token or secret.
  expect(page.url()).toBe(baseUrl());

  const sessionCookie = (await context.cookies()).find(
    (cookie) => cookie.name === 'sapilume_session',
  );
  expect(sessionCookie?.domain).toBe(new URL(baseUrl()).hostname);
  expect(sessionCookie?.domain).not.toBe('127.0.0.1');

  await page.getByRole('button', { name: /我知道了，继续/ }).click();
  await expect(page.getByText('选择界面语言')).toBeVisible();

  // Closing the page mid-onboarding resumes at the saved step, not from scratch.
  await page.reload();
  await expect(page.getByText('选择界面语言')).toBeVisible();

  await page.getByRole('button', { name: '完成，进入总控中心' }).click();
  await expect(page.getByText('正常')).toBeVisible();
  await expect(page.getByText(baseUrl())).toBeVisible();
  await context.close();
});

test('switching to English persists across reload', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'zh-CN' });
  const page = await context.newPage();
  await openControlCenter(page);

  // Onboarding already completed; the Home screen shows in the persisted language.
  await expect(page.getByText('正常')).toBeVisible();
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.getByText('Healthy')).toBeVisible();

  await page.reload();
  await expect(page.getByText('Healthy')).toBeVisible();
  await expect(page.getByText('Bookmark this address')).toBeHidden();
  await context.close();
});

test('opening a second tab does not invalidate the first tab CSRF token', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const first = await context.newPage();
  await openControlCenter(first);
  await expect(first.getByText('Healthy')).toBeVisible();

  const second = await context.newPage();
  await second.goto(baseUrl());
  await expect(second.getByText('Healthy')).toBeVisible();

  await first.getByRole('button', { name: '中文', exact: true }).click();
  await expect(first.getByText('正常')).toBeVisible();

  await second.getByRole('button', { name: 'English', exact: true }).click();
  await first.reload();
  await expect(first.getByText('Healthy')).toBeVisible();
  await context.close();
});

test('a rejected language command keeps the confirmed UI state and shows an error', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openControlCenter(page);
  await expect(page.getByText('Healthy')).toBeVisible();

  await page.route('**/api/v1/user-control/locale', async (route) => {
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'CSRF_TOKEN_MISMATCH' } }),
    });
  });
  await page.getByRole('button', { name: '中文', exact: true }).click();

  await expect(page.getByText('Healthy')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('The change was not saved');
  await context.close();
});

test('the bookmarked address and language survive a core restart', async ({
  browser,
}: {
  browser: Browser;
}) => {
  await stopCoreProcess();
  await startCoreProcess();

  const context = await browser.newContext({ locale: 'zh-CN' });
  const page = await context.newPage();
  await openControlCenter(page);
  await expect(page.getByText('Healthy')).toBeVisible();
  expect(page.url()).toBe(baseUrl());
  await context.close();
});
