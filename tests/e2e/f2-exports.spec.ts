import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { credentialSocketPathFor } from './credential-socket-path';
import {
  runE2EWithCleanup,
  freePort,
  type ProcessMessage,
  runE2ECleanup,
  shutdownCoreProcess,
  shutdownCredentialBroker,
  spawnOwnedE2EProcess,
  TestProcessResourceOwner,
  waitForLauncherOpen,
  waitForProcessMessage,
} from './process-message';

/**
 * P2-01E E2E: the human-readable export preview → confirm → publish flow,
 * the cancel path and the no-overwrite collision error, all through the
 * production browser surface against an isolated lifecycle installation.
 * Export destinations live outside the active data generation; file existence
 * is asserted from the harness side.
 */

let installationRoot: string;
let canonicalUrl: string;
let credentialSocketPath: string;
let credentialBroker: ChildProcess | null = null;
let coreProcess: ChildProcess | null = null;
let processOwner: TestProcessResourceOwner;
const exportRoots: string[] = [];

const credentialBrokerScript = fileURLToPath(new URL('./credential-broker.mjs', import.meta.url));
const commandWorkerScript = fileURLToPath(new URL('./command-worker.mjs', import.meta.url));

async function startCoreInstance(explicitPort?: number): Promise<void> {
  const child = spawnOwnedE2EProcess(
    processOwner,
    [commandWorkerScript, 'core', installationRoot, credentialSocketPath, ...(explicitPort === undefined ? [] : [String(explicitPort)])],
    {
      env: { ...process.env, SAPILUME_NO_AUTO_OPEN: '1' },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    },
  );
  const result = await waitForProcessMessage(child, 'core-ready', ['browser-open']);
  if (result.canonicalUrl === undefined || result.dataDir === undefined) {
    throw new Error('Core command process did not return its canonical URL and active data directory');
  }
  coreProcess = child;
  canonicalUrl = result.canonicalUrl;
}

async function stopCoreInstance(): Promise<void> {
  const child = coreProcess;
  if (child === null) return;
  coreProcess = null;
  await shutdownCoreProcess(child);
}

async function seedExport(input: { cognitions: number; withEvidence: boolean; statementSize?: number }): Promise<ProcessMessage> {
  const child = coreProcess;
  if (child === null) throw new Error('core is not running');
  const seeded = waitForProcessMessage(child, 'export-seeded', [], 150_000);
  child.send?.({ type: 'seed-export', ...input });
  return seeded;
}

async function openControlCenter(page: Page): Promise<void> {
  const child = spawnOwnedE2EProcess(processOwner, [commandWorkerScript, 'open', installationRoot, credentialSocketPath], {
    env: { ...process.env, SAPILUME_NO_AUTO_OPEN: '1' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const opened = await waitForLauncherOpen(child);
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
  await page.getByRole('button', { name: 'Finish and open the Control Center', exact: true }).click();
  await expect(readyHeading).toBeVisible();
}

async function navigateTo(page: Page, path: string) {
  await page.locator(`nav a[href="${path}"]`).click();
  await expect(page).toHaveURL(new URL(path, canonicalUrl).href);
}

test.beforeEach(async () => {
  processOwner = new TestProcessResourceOwner();
  installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-f201e-e2e-'));
  credentialSocketPath = credentialSocketPathFor(installationRoot);
  credentialBroker = spawnOwnedE2EProcess(processOwner, [credentialBrokerScript, credentialSocketPath], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await waitForProcessMessage(credentialBroker, 'credential-broker-ready');
  await startCoreInstance(await freePort());
});

test.afterEach(async () => {
  const broker = credentialBroker;
  credentialBroker = null;
  await runE2ECleanup('P2 export', [
    stopCoreInstance,
    () => shutdownCredentialBroker(broker),
    () => processOwner.close(),
    ...(process.platform === 'win32'
      ? exportRoots
          .splice(0)
          .reverse()
          .map((root) => () => rmSync(root, { recursive: true, force: true }))
      : [
          () => {
            while (exportRoots.length > 0) rmSync(exportRoots.pop()!, { recursive: true, force: true });
          },
        ]),
    () => rmSync(installationRoot, { recursive: true, force: true }),
  ]);
});

test('preview, confirm and publish run through the browser and land on disk', async ({ browser }: { browser: Browser }) => {
  test.setTimeout(120_000);
  const seeded = await seedExport({ cognitions: 2, withEvidence: true });
  expect(seeded.cognitionCount).toBe(2);
  const sourceId = seeded.sourceId;
  expect(typeof sourceId).toBe('string');
  const exportRoot = mkdtempSync(join(tmpdir(), 'sapilume-f201e-target-'));
  exportRoots.push(exportRoot);
  const destination = join(exportRoot, 'export-out');

  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await navigateTo(page, '/data-privacy');
      await expect(page.getByRole('heading', { name: 'Human-readable export', exact: true })).toBeVisible();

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
      expect(readFileSync(join(destination, 'evidence', `${sourceId}.md`), 'utf8')).toContain('e2e export evidence body');
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('an existing destination reports the no-overwrite error and stays untouched', async ({ browser }: { browser: Browser }) => {
  test.setTimeout(120_000);
  await seedExport({ cognitions: 1, withEvidence: false });
  const exportRoot = mkdtempSync(join(tmpdir(), 'sapilume-f201e-collision-'));
  exportRoots.push(exportRoot);
  const destination = join(exportRoot, 'export-out');
  mkdirSync(destination);
  writeFileSync(join(destination, 'keep.txt'), 'untouched');

  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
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
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('cancelling an in-flight export publishes nothing', async ({ browser }: { browser: Browser }) => {
  test.setTimeout(180_000);
  await seedExport({ cognitions: 3_000, withEvidence: false, statementSize: 160 });
  const cancelRoot = mkdtempSync(join(tmpdir(), 'sapilume-f201e-cancel-'));
  exportRoots.push(cancelRoot);
  const destination = join(cancelRoot, 'export-out');

  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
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
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});
