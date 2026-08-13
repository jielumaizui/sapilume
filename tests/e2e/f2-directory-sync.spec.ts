import { expect, test, type Browser, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * P2-01C E2E: directory binding authorization, first and follow-up scans,
 * outcome visibility and retire through the production browser surface.
 * Everything runs against a temporary data dir and a synthetic fixture tree
 * inside it.
 */

let dataDir: string;
let fixtureRoot: string;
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

async function openControlCenter(page: Page): Promise<void> {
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
  await page.goto(opened.openedUrl);
  await expect(page).toHaveURL(canonicalUrl);
}

async function openReadyControlCenter(page: Page): Promise<void> {
  await openControlCenter(page);
  const bookmarkContinue = page.getByRole('button', {
    name: '我知道了，继续 / Got it, continue',
    exact: true,
  });
  const readyHeading = page.locator('[data-garden-hero]');
  await expect(bookmarkContinue).toBeVisible();
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await bookmarkContinue.click();
  await page
    .getByRole('button', { name: 'Finish and open the Control Center', exact: true })
    .click();
  await expect(readyHeading).toBeVisible();
}

async function navigateTo(page: Page, path: string) {
  await page.locator(`nav a[href="${path}"]`).click();
  await expect(page).toHaveURL(new URL(path, canonicalUrl).href);
}

test.beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-f201c-e2e-'));
  fixtureRoot = join(dataDir, 'directory-fixture');
  mkdirSync(fixtureRoot, { recursive: true });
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

test('directory authorization, scans, outcomes and retire run through the browser', async ({
  browser,
}: {
  browser: Browser;
}) => {
  test.setTimeout(120_000);
  writeFileSync(join(fixtureRoot, 'alpha.md'), '# alpha\n');
  writeFileSync(join(fixtureRoot, 'beta.md'), '# beta\n');
  writeFileSync(join(fixtureRoot, 'notes.exe'), 'MZ synthetic');

  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/sources');
  await expect(page.getByRole('heading', { name: 'Directories', exact: true })).toBeVisible();
  await expect(page.getByText('No directory is bound yet.', { exact: true })).toBeVisible();

  // Consent flow: path → bounded preview → confirm.
  await page.getByLabel('Directory path', { exact: true }).fill(fixtureRoot);
  await page.getByRole('button', { name: 'Preview directory', exact: true }).click();
  const preview = page.getByTestId('directory-preview');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('Total files');
  await expect(preview).toContainText('unsupported 1');
  await page.getByRole('button', { name: 'Authorize and bind', exact: true }).click();

  // The first scan drains through the MAINTENANCE lane; the summary reports it.
  const summary = page.getByTestId('directory-scan-summary');
  await expect(summary).toContainText('new 2', { timeout: 30_000 });
  await expect(summary).toContainText('unsupported 1');

  // Imported files are ordinary Sources.
  await expect(page.getByRole('button', { name: /alpha\.md/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: /beta\.md/ })).toBeVisible();

  // A content change becomes CHANGED on the next scan.
  await new Promise((resolve) => setTimeout(resolve, 20));
  writeFileSync(join(fixtureRoot, 'alpha.md'), '# alpha revised\n');
  await page.getByRole('button', { name: 'Scan now', exact: true }).click();
  await expect(summary).toContainText('#2', { timeout: 30_000 });
  await expect(summary).toContainText('changed 1');

  // A deletion drains through the Source deletion chain inside a complete cut:
  // the row stays visible with its honest CONTENT_REMOVED lifecycle.
  rmSync(join(fixtureRoot, 'beta.md'));
  await page.getByRole('button', { name: 'Scan now', exact: true }).click();
  await expect(summary).toContainText('#3', { timeout: 30_000 });
  await expect(summary).toContainText('deleted 1');
  await expect(page.getByRole('button', { name: /beta\.md/ })).toContainText('CONTENT_REMOVED', {
    timeout: 30_000,
  });

  // Entry-level outcomes are visible with honest bilingual reasons.
  await page.getByRole('button', { name: 'Show entries', exact: true }).click();
  await expect(page.getByText('Unsupported (not imported)', { exact: true })).toBeVisible();
  await expect(page.getByText('Missing, deleted', { exact: true })).toBeVisible();
  await expect(page.getByText('Change imported', { exact: true })).toBeVisible();

  // Retire previews the drain denominator, then executes on confirm.
  await page.getByRole('button', { name: 'Retire binding', exact: true }).click();
  await expect(page.getByText(/Retiring drains these Sources/)).toBeVisible();
  await page.getByRole('button', { name: 'Confirm retire', exact: true }).click();
  await expect(page.getByText('Retired', { exact: true })).toBeVisible({ timeout: 30_000 });
  // The Sources projection follows within one maintenance pass; re-navigating
  // refetches the list until the drained lifecycle is visible.
  await expect.poll(async () => {
    await navigateTo(page, '/');
    await navigateTo(page, '/sources');
    return page.getByRole('button', { name: /alpha\.md/ }).textContent().catch(() => null);
  }, { timeout: 30_000, intervals: [500, 1_000, 2_000] }).toContain('CONTENT_REMOVED');
  await context.close();
});
