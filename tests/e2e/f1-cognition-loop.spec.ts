import { expect, test, type Browser, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * F1-11 deterministic browser regression: a real markdown import enqueues
 * the real chunked DISTILL operation (never a whole-file model request),
 * its owner result drives the three Cognition spaces, and delete invalidates
 * the real browser cache. The local contract model protects the production
 * browser/owner path; isolated live Codex/model evidence is recorded
 * separately and is never replaced by this test.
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

async function openControlCenter(page: Page, initialPath: string = '/'): Promise<void> {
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

async function openReadyControlCenter(page: Page): Promise<void> {
  await openControlCenter(page);
  const bookmarkContinue = page.getByRole('button', {
    name: '我知道了，继续 / Got it, continue',
    exact: true,
  });
  const readyHeading = page.getByRole('heading', { name: 'Projects', exact: true });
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

/**
 * The local contract server: answers every request (synthetic smoke and the
 * real window requests alike) with a valid batch echoing the request window;
 * the type is WorldClaim because file evidence is DOCUMENT-role.
 */
class ModelContractServer {
  readonly recordedSpanCounts: number[] = [];
  private server: Server | null = null;
  baseUrl = '';

  async start(): Promise<void> {
    this.server = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const payload = JSON.parse(
          body.messages.find((message) => message.role === 'user')?.content ?? '{}',
        ) as { spans: Array<{ spanId: string; sourceRevisionId: string }> };
        this.recordedSpanCounts.push(payload.spans.length);
        const firstSpan = payload.spans[0];
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-e2e-distill',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    interpretations: [
                      {
                        statement: 'Synthetic E2E distill statement.',
                        type: 'WorldClaim',
                        targetSpanIds: [firstSpan?.spanId ?? 'missing'],
                        sourceRevisionIds: [firstSpan?.sourceRevisionId ?? 'missing'],
                        uncertainty: 'LOW',
                        scope: 'PROJECT',
                        allowedInfluence: ['RETRIEVAL'],
                        persistence: 'DURABLE',
                        temporalValidity: { kind: 'STANDING' },
                        relation: null,
                      },
                    ],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolveListen) => this.server?.listen(0, '127.0.0.1', resolveListen));
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolveClose) => this.server?.close(() => resolveClose()));
    this.server = null;
  }
}

test.beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-f106-e2e-'));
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

test('import & distill enqueues the real chunked operation and Diagnostics shows honest coverage', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const contract = new ModelContractServer();
  await contract.start();
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);

  // Activate the local model against the contract server.
  await navigateTo(page, '/settings');
  await page.getByRole('textbox', { name: 'Endpoint URL', exact: true }).fill(`${contract.baseUrl}/v1/chat/completions`);
  await page.getByRole('textbox', { name: 'Model ID', exact: true }).fill('qwen3-synthetic');
  await page.getByRole('combobox', { name: 'Credential action', exact: true }).selectOption('clear');
  await page.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await expect(page.getByText('Candidate saved.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(page.getByText('Synthetic smoke passed; ready to activate.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(page.getByText('Profile activated.', { exact: true })).toBeVisible();

  // The LOCAL processing grant is explicit, exactly scoped to the profile.
  await page.getByTestId('model-local-grant-required').getByRole('button').click();
  await expect(page.getByTestId('model-local-granted')).toBeVisible();

  // Create a project and import a real multi-paragraph markdown with distill.
  await navigateTo(page, '/');
  await page.getByRole('textbox', { name: 'New project name', exact: true }).fill('Distill Project');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(
    page.getByRole('region', { name: 'Projects' }).getByText('Distill Project', { exact: true }),
  ).toBeVisible();

  await navigateTo(page, '/data-privacy');
  await page
    .getByRole('combobox', { name: 'Target project', exact: true })
    .selectOption({ label: 'Distill Project' });
  const text = Array.from(
    { length: 6 },
    (_, index) => `# section ${index}\n\nsynthetic paragraph ${index} 世界`,
  ).join('\n\n');
  const filePath = join(dataDir, 'synthetic-distill.md');
  writeFileSync(filePath, text);
  await page.getByLabel('File (.txt / .md)', { exact: true }).setInputFiles(filePath);
  await page.getByTestId('file-import-mode-distill').check();
  await page.getByRole('button', { name: 'Import this file', exact: true }).click();
  const result = page.getByTestId('file-import-result');
  await expect(result).toBeVisible();
  await expect(page.getByTestId('file-import-distill-queued')).toBeVisible();

  // The background lane runs the real chunked windows; Diagnostics reports
  // them in plain language (covered ≥ 1, failed = 0, nothing pending).
  await navigateTo(page, '/system');
  const cognitionCard = page
    .getByRole('heading', { name: 'Cognition work', exact: true })
    .locator('xpath=ancestor::section[1]');
  await expect
    .poll(
      async () => {
        await page.reload();
        const technical = cognitionCard.locator('details');
        await technical.locator('summary').click();
        return cognitionCard.locator('details').textContent();
      },
      { timeout: 30_000 },
    )
    .toMatch(/coverage \/ holes\s*[1-9]\d*\s*\/\s*0/);
  // Every model request carried a bounded span window — never the whole file.
  expect(Math.max(...contract.recordedSpanCounts)).toBeLessThanOrEqual(32);
  await context.close();
  await contract.stop();
});

test('direct cognition actions keep Source evidence, avoid a model call and show the withdrawn result honestly', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const contract = new ModelContractServer();
  await contract.start();
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);

  // Seed one real Cognition through the normal model path. The later actions
  // are deliberately browser commands on that immutable current head.
  await navigateTo(page, '/settings');
  await page.getByRole('textbox', { name: 'Endpoint URL', exact: true }).fill(`${contract.baseUrl}/v1/chat/completions`);
  await page.getByRole('textbox', { name: 'Model ID', exact: true }).fill('qwen3-synthetic');
  await page.getByRole('combobox', { name: 'Credential action', exact: true }).selectOption('clear');
  await page.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await page.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(page.getByText('Synthetic smoke passed; ready to activate.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Activate', exact: true }).click();
  await page.getByTestId('model-local-grant-required').getByRole('button').click();

  await navigateTo(page, '/');
  await page.getByRole('textbox', { name: 'New project name', exact: true }).fill('Direct actions Project');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('button', { name: 'Set as current', exact: true }).click();
  await navigateTo(page, '/data-privacy');
  await page
    .getByRole('combobox', { name: 'Target project', exact: true })
    .selectOption({ label: 'Direct actions Project' });
  const filePath = join(dataDir, 'direct-actions.md');
  writeFileSync(filePath, '# Direct actions\n\nsource evidence stays after Forget.');
  await page.getByLabel('File (.txt / .md)', { exact: true }).setInputFiles(filePath);
  await page.getByTestId('file-import-mode-distill').check();
  await page.getByRole('button', { name: 'Import this file', exact: true }).click();
  await expect(page.getByTestId('file-import-distill-queued')).toBeVisible();

  await navigateTo(page, '/hive');
  const cognitionButton = page.getByRole('button', {
    name: /Synthetic E2E distill statement\./,
  });
  await expect
    .poll(
      async () => {
        await page.reload();
        // Do not reload again while the lazy route is still resolving: that
        // would continually cancel the page import rather than observe the
        // background model worker.
        await expect(page.getByText('Opening page…', { exact: true })).toHaveCount(0);
        return cognitionButton.count();
      },
      { timeout: 30_000 },
    )
    .toBe(1);
  await cognitionButton.click();
  const inspector = page.getByRole('dialog', { name: 'Cognition Hive' });
  await expect(inspector.getByText('Synthetic E2E distill statement.', { exact: true })).toBeVisible();
  const modelRequestsBeforeDirectActions = contract.recordedSpanCounts.length;

  // The provenance trail is a real, refresh-safe browser-history chain:
  // Hive Cognition -> creating Workshop operation -> exact Source span.
  await inspector.getByRole('button', { name: 'View its creation in Workshop', exact: true }).click();
  await expect(page).toHaveURL(/\/workshop\?[^#]*inspect=cognition-operation/u);
  const workshopInspector = page.getByRole('dialog', { name: 'Cognition Workshop' });
  await expect(workshopInspector.getByRole('button', { name: /Open source span 1/u })).toBeVisible();
  await workshopInspector.getByRole('button', { name: /Open source span 1/u }).click();
  await expect(page).toHaveURL(/\/sources\?[^#]*inspect=source[^#]*evidenceSpanId=/u);
  const exactEvidence = page.locator(
    '[data-evidence-span-id][aria-label="Source span referenced by the current cognition"]',
  );
  await expect(exactEvidence).toHaveAttribute(
    'aria-label',
    'Source span referenced by the current cognition',
  );
  await expect(exactEvidence).toBeFocused();

  await page.goBack();
  await expect(page).toHaveURL(/\/workshop\?[^#]*inspect=cognition-operation/u);
  await expect(page.getByRole('dialog', { name: 'Cognition Workshop' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/hive\?[^#]*inspect=cognition/u);
  await expect(inspector).toBeVisible();

  await inspector.getByRole('button', { name: 'Change scope', exact: true }).click();
  const scopeDialog = page.getByRole('dialog', { name: 'Change cognition scope' });
  await scopeDialog.getByRole('radio', { name: 'All projects', exact: true }).check();
  await scopeDialog.getByRole('button', { name: 'Confirm action', exact: true }).click();
  await expect(inspector.getByText('USER_GLOBAL', { exact: true })).toBeVisible();

  await inspector.getByRole('button', { name: 'Correct', exact: true }).click();
  const correctionDialog = page.getByRole('dialog', { name: 'Correct cognition' });
  await correctionDialog.getByRole('textbox', { name: 'Corrected statement', exact: true }).fill(
    'Corrected direct-action cognition.',
  );
  await correctionDialog.getByRole('button', { name: 'Confirm action', exact: true }).click();
  await expect(inspector.getByText('Corrected direct-action cognition.', { exact: true })).toBeVisible();

  await inspector.getByRole('button', { name: 'Forget', exact: true }).click();
  const forgetDialog = page.getByRole('dialog', { name: 'Forget this cognition' });
  await forgetDialog.getByRole('button', { name: 'Confirm forget', exact: true }).click();
  await expect(
    inspector.getByText('This cognition was withdrawn; its original source and evidence remain.', { exact: true }),
  ).toBeVisible();
  expect(contract.recordedSpanCounts).toHaveLength(modelRequestsBeforeDirectActions);

  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await navigateTo(page, '/sources');
  await page.getByRole('button', { name: /Manual file/ }).first().click();
  const sourceInspector = page.getByRole('dialog', { name: 'Sources' });
  await expect(sourceInspector.getByText(/source evidence stays after Forget\./)).toBeVisible();

  // The source-delete path uses a generation-bound preview and reports its
  // real participant receipt. This source's only cognition was already
  // withdrawn, so the preview must not invent a second retraction.
  await sourceInspector.getByRole('button', { name: 'Delete source', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: 'Confirm source deletion' });
  await expect(deleteDialog.getByText('Affected cognition', { exact: true })).toBeVisible();
  await expect(deleteDialog.locator('dd')).toHaveText(['0', '0', '0']);
  await deleteDialog.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
  await expect(
    sourceInspector.getByText('The source was deleted and every participant completed.', { exact: true }),
  ).toBeVisible();

  await context.close();
  await contract.stop();
});

test('deleting live cognition stays fail-closed through real IndexedDB cache recovery', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const contract = new ModelContractServer();
  await contract.start();
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);

  await navigateTo(page, '/settings');
  await page.getByRole('textbox', { name: 'Endpoint URL', exact: true }).fill(`${contract.baseUrl}/v1/chat/completions`);
  await page.getByRole('textbox', { name: 'Model ID', exact: true }).fill('qwen3-synthetic');
  await page.getByRole('combobox', { name: 'Credential action', exact: true }).selectOption('clear');
  await page.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await page.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(page.getByText('Synthetic smoke passed; ready to activate.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Activate', exact: true }).click();
  await page.getByTestId('model-local-grant-required').getByRole('button').click();

  await navigateTo(page, '/');
  await page.getByRole('textbox', { name: 'New project name', exact: true }).fill('Live delete cache Project');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('button', { name: 'Set as current', exact: true }).click();
  await navigateTo(page, '/data-privacy');
  await page
    .getByRole('combobox', { name: 'Target project', exact: true })
    .selectOption({ label: 'Live delete cache Project' });
  const filePath = join(dataDir, 'live-delete-cache.md');
  writeFileSync(filePath, '# Live delete cache\n\nthis source must not reappear from IndexedDB.');
  await page.getByLabel('File (.txt / .md)', { exact: true }).setInputFiles(filePath);
  await page.getByTestId('file-import-mode-distill').check();
  await page.getByRole('button', { name: 'Import this file', exact: true }).click();
  await expect(page.getByTestId('file-import-distill-queued')).toBeVisible();

  await navigateTo(page, '/hive');
  const cognitionButton = page.getByRole('button', { name: /Synthetic E2E distill statement\./ });
  await expect
    .poll(
      async () => {
        await page.reload();
        await expect(page.getByText('Opening page…', { exact: true })).toHaveCount(0);
        return cognitionButton.count();
      },
      { timeout: 30_000 },
    )
    .toBe(1);

  await navigateTo(page, '/sources');
  const sourceButton = page.getByRole('button', { name: /Manual file/ }).first();
  await expect(sourceButton).toBeVisible();
  await expect.poll(() => page.evaluate(async () => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('sapilume-display-cache');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const count = database.transaction('records', 'readonly').objectStore('records').count();
      count.onerror = () => reject(count.error);
      count.onsuccess = () => {
        database.close();
        resolve(count.result);
      };
    };
  }))).toBeGreaterThan(0);

  await sourceButton.click();
  const inspector = page.getByRole('dialog', { name: 'Sources' });
  await inspector.getByRole('button', { name: 'Delete source', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: 'Confirm source deletion' });
  await expect(deleteDialog.locator('dd')).toHaveText(['1', '0', '1']);
  await deleteDialog.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
  await expect(
    inspector.getByText('The source was deleted and every participant completed.', { exact: true }),
  ).toBeVisible();
  // Deletion status remains observable in the inspector until the user
  // closes it; leave through the same visible control before navigating to
  // the cache-recovery read path.
  await inspector.getByRole('button', { name: 'Close details', exact: true }).click();

  let releaseCacheVersion: () => void = () => {};
  const cacheVersionGate = new Promise<void>((resolve) => {
    releaseCacheVersion = resolve;
  });
  let markCacheVersionRequested: () => void = () => {};
  const cacheVersionRequested = new Promise<void>((resolve) => {
    markCacheVersionRequested = resolve;
  });
  await page.route('**/api/v1/display-cache-version*', async (route) => {
    markCacheVersionRequested();
    await cacheVersionGate;
    await route.continue();
  });
  await page.reload();
  await cacheVersionRequested;
  // The old record still exists in the real browser database, but cannot be
  // painted while the authoritative eligibility version is unresolved.
  await expect(page.getByRole('button', { name: /Manual file/ })).toHaveCount(0);
  releaseCacheVersion();
  await expect(page.getByText('This project has no sources yet.', { exact: true })).toBeVisible();
  await page.unroute('**/api/v1/display-cache-version*');

  await navigateTo(page, '/hive');
  await expect(page.getByText('This project has no usable cognition yet.', { exact: true })).toBeVisible();
  await context.close();
  await contract.stop();
});
