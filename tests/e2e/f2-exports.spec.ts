import { expect, test, type Browser, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * P2-01E E2E: the human-readable export preview → confirm → publish flow,
 * the cancel path and the no-overwrite collision error, all through the
 * production browser surface against a temporary data dir. Export
 * destinations live outside the data dir; file existence is asserted from
 * the harness side.
 */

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
  cognitionCount?: number;
  sourceId?: string | null;
  error?: { code?: string; message: string };
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createTcpServer();
    server.listen(0, '127.0.0.1', () => {
      const free = (server.address() as AddressInfo).port;
      server.close(() => resolvePort(free));
    });
    server.on('error', rejectPort);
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
      env: { ...process.env, SAPILUME_NO_AUTO_OPEN: '1', SAPILUME_E2E_NO_CODEX_PROBE: '1' },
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
  if (child === null) return;
  coreProcess = null;
  const stopped = waitForProcessMessage(child, 'core-stopped');
  const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  child.send?.({ type: 'stop' });
  await stopped;
  await exited;
}

async function seedExport(input: {
  cognitions: number;
  withEvidence: boolean;
  statementSize?: number;
}): Promise<ProcessMessage> {
  const child = coreProcess;
  if (child === null) throw new Error('core is not running');
  const seeded = waitForProcessMessage(child, 'export-seeded');
  child.send?.({ type: 'seed-export', ...input });
  return seeded;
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
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-f201e-e2e-'));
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

test('preview, confirm and publish run through the browser and land on disk', async ({
  browser,
}: {
  browser: Browser;
}) => {
  test.setTimeout(120_000);
  const seeded = await seedExport({ cognitions: 2, withEvidence: true });
  expect(seeded.cognitionCount).toBe(2);
  const sourceId = seeded.sourceId;
  expect(typeof sourceId).toBe('string');
  const destination = mkdtempSync(join(tmpdir(), 'sapilume-f201e-target-'));
  rmSync(destination, { recursive: true, force: true });

  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/data-privacy');
  await expect(page.getByRole('heading', { name: 'Human-readable export', exact: true }))
    .toBeVisible();

  await page.getByRole('radio', { name: 'Cognitions + evidence content', exact: true }).check();
  await expect(page.getByText(/treat the exported folder as sensitive data/)).toBeVisible();
  await page.getByLabel('Destination path', { exact: true }).fill(destination);
  await page.getByRole('button', { name: 'Preview export', exact: true }).click();
  const summary = page.getByTestId('export-preview-summary');
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('2 cognitions');
  await expect(summary).toContainText('1 evidence spans');
  await page.getByRole('button', { name: 'Confirm export', exact: true }).click();

  const result = page.getByTestId('export-result');
  await expect(result).toBeVisible({ timeout: 30_000 });
  await expect(result).toContainText('Export completed');
  await expect(page.getByTestId('export-published-path')).toHaveText(destination);

  // The published tree is asserted from the harness side, outside the data dir.
  const manifest = JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8')) as {
    cognitionCount: number;
    evidenceSpanCount: number;
    includeEvidence: boolean;
    files: { path: string; sha256: string; bytes: number }[];
  };
  expect(manifest.cognitionCount).toBe(2);
  expect(manifest.evidenceSpanCount).toBe(1);
  expect(manifest.includeEvidence).toBe(true);
  expect(existsSync(join(destination, 'cognitions', 'e2e-cognition-0.md'))).toBe(true);
  expect(
    readFileSync(join(destination, 'evidence', `${sourceId}.md`), 'utf8'),
  ).toContain('e2e export evidence body');
  await context.close();
});

test('an existing destination reports the no-overwrite error and stays untouched', async ({
  browser,
}: {
  browser: Browser;
}) => {
  test.setTimeout(120_000);
  await seedExport({ cognitions: 1, withEvidence: false });
  const destination = mkdtempSync(join(tmpdir(), 'sapilume-f201e-collision-'));
  writeFileSync(join(destination, 'keep.txt'), 'untouched');

  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/data-privacy');
  await page.getByLabel('Destination path', { exact: true }).fill(destination);
  await page.getByRole('button', { name: 'Preview export', exact: true }).click();
  await expect(page.getByTestId('export-preview-summary')).toBeVisible();
  await page.getByRole('button', { name: 'Confirm export', exact: true }).click();

  await expect(page.getByTestId('export-error')).toContainText('never overwrite', {
    timeout: 30_000,
  });
  expect(readFileSync(join(destination, 'keep.txt'), 'utf8')).toBe('untouched');
  await context.close();
});

test('cancelling an in-flight export publishes nothing', async ({
  browser,
}: {
  browser: Browser;
}) => {
  test.setTimeout(180_000);
  await seedExport({ cognitions: 3_000, withEvidence: false, statementSize: 160 });
  const destination = join(mkdtempSync(join(tmpdir(), 'sapilume-f201e-cancel-')), 'export-out');

  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/data-privacy');
  await page.getByLabel('Destination path', { exact: true }).fill(destination);
  await page.getByRole('button', { name: 'Preview export', exact: true }).click();
  const summary = page.getByTestId('export-preview-summary');
  await expect(summary).toContainText('3000 cognitions', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Confirm export', exact: true }).click();
  await expect(page.getByTestId('export-progress')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel export', exact: true }).click();

  await expect(page.getByTestId('export-cancelled')).toContainText('nothing was published', {
    timeout: 30_000,
  });
  expect(existsSync(destination)).toBe(false);
  await context.close();
});
