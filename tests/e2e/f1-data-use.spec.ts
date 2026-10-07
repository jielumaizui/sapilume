import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { openModelConfiguration } from './control-center-fixture';
import { credentialSocketPathFor } from './credential-socket-path';
import {
  freePort,
  runE2ECleanup,
  runE2EWithCleanup,
  shutdownCoreProcess,
  shutdownCredentialBroker,
  spawnOwnedE2EProcess,
  TestProcessResourceOwner,
  waitForLauncherOpen,
  waitForProcessMessage,
} from './process-message';

/**
 * F1-02 E2E: real manual file import, scoped grant separation and Settings
 * CAS/error placement through the production browser surface. Everything
 * runs against an isolated lifecycle installation and synthetic file content.
 */

let dataDir: string;
let installationRoot: string;
let canonicalUrl: string;
let credentialSocketPath: string;
let credentialBroker: ChildProcess | null = null;
let coreProcess: ChildProcess | null = null;
let processOwner: TestProcessResourceOwner;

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
  dataDir = result.dataDir;
}

async function stopCoreInstance(): Promise<void> {
  const child = coreProcess;
  if (child === null) {
    return;
  }
  coreProcess = null;
  await shutdownCoreProcess(child);
}

async function openControlCenter(page: Page, initialPath: string = '/'): Promise<void> {
  const child = spawnOwnedE2EProcess(processOwner, [commandWorkerScript, 'open', installationRoot, credentialSocketPath], {
    env: { ...process.env, SAPILUME_NO_AUTO_OPEN: '1' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const opened = await waitForLauncherOpen(child);
  expect(opened.canonicalUrl).toBe(canonicalUrl);
  const initialUrl = new URL(opened.openedUrl);
  initialUrl.pathname = initialPath;
  await page.goto(initialUrl.href);
  await expect(page).toHaveURL(new URL(initialPath, canonicalUrl).href);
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

async function navigateTo(page: Page, path: string) {
  await page.locator(`nav a[href="${path}"]`).click();
  await expect(page).toHaveURL(new URL(path, canonicalUrl).href);
}

test.beforeEach(async () => {
  processOwner = new TestProcessResourceOwner();
  installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-f102-e2e-'));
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
  await runE2ECleanup('F1 data use', [
    stopCoreInstance,
    () => shutdownCredentialBroker(broker),
    () => processOwner.close(),
    () => rmSync(installationRoot, { recursive: true, force: true }),
  ]);
});

test('a real markdown file imports through Data & privacy with honest facts', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);

      await navigateTo(page, '/data-privacy');
      await expect(page.getByRole('heading', { name: 'Import a file', exact: true })).toBeVisible();

      const text = '# F1 import\n\nfirst paragraph 世界\n\nsecond paragraph\n';
      const filePath = join(dataDir, 'synthetic-import.md');
      writeFileSync(filePath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
      await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(filePath);
      await expect(page.getByText('Import only', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Import this file', exact: true }).click();

      const result = page.getByTestId('file-import-result');
      await expect(result).toBeVisible();
      await expect(result.getByText('Imported as a source', { exact: true })).toBeVisible();
      await expect(result.getByText('UTF-8 BOM stripped', { exact: true })).toBeVisible();
      await expect(result.getByText('Original size', { exact: true })).toBeVisible();

      // The operation-scoped authorization shows up as a scoped grant, not a toggle.
      const manualCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Manual file import', exact: true }) });
      await manualCard.locator('summary', { hasText: 'Technical details' }).click();
      await expect(manualCard.getByText(/Scoped grants 1/)).toBeVisible();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

/**
 * Minimal stored (uncompressed) zip writer — just enough to build a real
 * DOCX in-process without a fixture file or a new dev dependency.
 */
function crc32(bytes: Buffer): number {
  let crc = 0xff_ff_ff_ff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xed_b8_83_20 : 0);
    }
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

function storedZip(entries: ReadonlyArray<readonly [string, Buffer]>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, payload] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const checksum = crc32(payload);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04_03_4b_50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(payload.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02_01_4b_50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt32LE(checksum, 16);
    head.writeUInt32LE(payload.byteLength, 20);
    head.writeUInt32LE(payload.byteLength, 24);
    head.writeUInt16LE(nameBytes.byteLength, 28);
    head.writeUInt32LE(offset, 42);
    chunks.push(local, nameBytes, payload);
    central.push(head, nameBytes);
    offset += 30 + nameBytes.byteLength + payload.byteLength;
  }
  const centralStart = offset;
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.byteLength, 12);
  end.writeUInt32LE(centralStart, 16);
  return Buffer.concat([...chunks, centralBytes, end]);
}

function minimalDocx(paragraphs: readonly string[]): Buffer {
  const body = paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('');
  return storedZip([
    ['[Content_Types].xml', Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', 'utf8')],
    [
      'word/document.xml',
      Buffer.from(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
        'utf8',
      ),
    ],
  ]);
}

test('a real docx file imports through the bounded office worker with parsed facts', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);

      await navigateTo(page, '/data-privacy');
      const filePath = join(dataDir, 'synthetic-import.docx');
      writeFileSync(filePath, minimalDocx(['Worker parsed paragraph', 'Second worker paragraph']));
      await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(filePath);
      await page.getByRole('button', { name: 'Import this file', exact: true }).click();

      const result = page.getByTestId('file-import-result');
      await expect(result).toBeVisible();
      await expect(result.getByText('Imported as a source', { exact: true })).toBeVisible();
      await expect(result.getByText('Parsed text extraction', { exact: true })).toBeVisible();

      // The Inspector shows the representation facts (parser and version).
      await navigateTo(page, '/sources');
      const sourceButton = page.getByRole('button', { name: /synthetic-import\.docx/u });
      await expect(sourceButton).toBeVisible();
      await sourceButton.click();
      const sourceInspector = page.getByRole('dialog', { name: 'Sources' });
      await expect(sourceInspector.getByText('docx v1', { exact: true })).toBeVisible();
      await expect(sourceInspector.getByText('Worker parsed paragraph', { exact: true })).toBeVisible();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('a deeply nested HTML file imports through the real worker and remains readable after reload', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup('deep HTML browser context', async () => {
    const page = await context.newPage();
    await openReadyControlCenter(page);
    await navigateTo(page, '/data-privacy');
    const filePath = join(dataDir, 'nested-10000.html');
    const text = 'Deep HTML remains readable';
    writeFileSync(filePath, `<html><body><p>${'<span>'.repeat(10_000)}${text}${'</span>'.repeat(10_000)}</p></body></html>`);
    await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(filePath);
    await page.getByRole('button', { name: 'Import this file', exact: true }).click();
    const result = page.getByTestId('file-import-result');
    await expect(result.getByText('Imported as a source', { exact: true })).toBeVisible();
    await expect(result.getByText('Parsed text extraction', { exact: true })).toBeVisible();
    await navigateTo(page, '/sources');
    await page.reload();
    await page.getByRole('button', { name: /nested-10000\.html/u }).click();
    const inspector = page.getByRole('dialog', { name: 'Sources' });
    await expect(inspector.getByText('html v1', { exact: true })).toBeVisible();
    await expect(inspector.getByText(text, { exact: true })).toBeVisible();
  }, [() => context.close()]);
});

test('the eleven data uses stay independent and grant/revoke persists across reload', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await navigateTo(page, '/data-privacy');

      const captureCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'New conversation capture', exact: true }) });
      const contextCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Context delivery', exact: true }) });
      const historyCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Conversation history read', exact: true }) });
      const manualCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Manual file import', exact: true }) });
      const modelCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Cognition model processing', exact: true }) });
      const directoryCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Directory sync', exact: true }) });
      const feedbackCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'User feedback capture', exact: true }) });
      const improvementCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Improvement analysis', exact: true }) });
      const externalSearchCard = page
        .getByRole('listitem')
        .filter({ has: page.getByRole('heading', { name: 'External evidence search requests', exact: true }) });
      const capabilityCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Capability execution', exact: true }) });
      const publicFetchCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Public web fetching', exact: true }) });

      await expect(page.getByText('Off', { exact: true })).toHaveCount(11);
      // Capture has one standing toggle; Context and history are Agent-scoped.
      // The other uses are operation-, profile- or command-scoped and never acquire a broad toggle here.
      for (const boundedCard of [manualCard, modelCard, directoryCard, feedbackCard, improvementCard, externalSearchCard, publicFetchCard, capabilityCard]) {
        await expect(boundedCard.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
      }

      await captureCard.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(captureCard.getByText('On', { exact: true })).toBeVisible();
      await expect(contextCard.getByText('Off', { exact: true })).toBeVisible();
      await expect(historyCard.getByText('Off', { exact: true })).toBeVisible();
      await expect(page.getByText('Off', { exact: true })).toHaveCount(10);

      await page.reload();
      await expect(captureCard.getByText('On', { exact: true })).toBeVisible();
      await expect(contextCard.getByText('Off', { exact: true })).toBeVisible();

      await captureCard.getByRole('button', { name: 'Turn off', exact: true }).click();
      await expect(page.getByText('Off', { exact: true })).toHaveCount(11);

      const contextToggle = contextCard.getByRole('button', { name: 'Codex · Turn on', exact: true });
      await contextToggle.click();
      await expect(contextCard.getByText('On', { exact: true })).toBeVisible();
      await expect(historyCard.getByText('Off', { exact: true })).toBeVisible();
      await expect(contextCard.getByRole('button', { name: 'Codex · Turn off', exact: true })).toBeEnabled();
      await page.reload();
      await expect(contextCard.getByRole('button', { name: 'Codex · Turn off', exact: true })).toBeEnabled();
      await contextCard.getByRole('button', { name: 'Codex · Turn off', exact: true }).click();
      await expect(contextCard.getByText('Off', { exact: true })).toBeVisible();
      await page.reload();
      await expect(contextCard.getByRole('button', { name: 'Codex · Turn on', exact: true })).toBeEnabled();

      const historyToggle = historyCard.getByRole('button', { name: 'Codex · Turn on', exact: true });
      await historyToggle.click();
      await expect(historyCard.getByText('On', { exact: true })).toBeVisible();
      await expect(contextCard.getByText('Off', { exact: true })).toBeVisible();
      await page.reload();
      await expect(historyCard.getByRole('button', { name: 'Codex · Turn off', exact: true })).toBeEnabled();
      await historyCard.getByRole('button', { name: 'Codex · Turn off', exact: true }).click();
      await expect(historyCard.getByText('Off', { exact: true })).toBeVisible();
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('Settings saves the file limit and surfaces a CAS conflict at the field', async ({ browser }: { browser: Browser }) => {
  const contextA = await browser.newContext({ locale: 'en-US' });
  let contextB: Awaited<ReturnType<Browser['newContext']>> | undefined;
  await runE2EWithCleanup(
    'configuration browser contexts',
    async () => {
      const pageA = await contextA.newPage();
      await openReadyControlCenter(pageA);
      await navigateTo(pageA, '/settings');

      const fileCardA = pageA.locator('[data-configuration-key="file.max_size_mib"]');
      const input = fileCardA.getByRole('spinbutton', { name: 'File import limit', exact: true });
      await expect(input).toHaveValue('');
      await expect(fileCardA).toContainText(/Revision\s*0/);

      // A second browser page holds a stale revision of the same entry.
      contextB = await browser.newContext({ locale: 'en-US' });
      const pageB = await contextB.newPage();
      await openControlCenter(pageB, '/settings');
      const fileCardB = pageB.locator('[data-configuration-key="file.max_size_mib"]');
      const inputB = fileCardB.getByRole('spinbutton', { name: 'File import limit', exact: true });
      await expect(inputB).toHaveValue('');

      await input.fill('5');
      await fileCardA.getByRole('button', { name: 'Check & save', exact: true }).click();
      await expect(fileCardA).toContainText(/Revision\s*1/);
      await expect(fileCardA).toContainText(/Effective\s*5/);

      await inputB.fill('7');
      await fileCardB.getByRole('button', { name: 'Check & save', exact: true }).click();
      const conflict = pageB.getByTestId('configuration-catalog-error');
      await expect(conflict).toBeVisible();
      await expect(conflict).toContainText('CONFIGURATION_REVISION_CONFLICT');
      // The losing page keeps the old confirmed value until it reloads.
      await expect(fileCardA).toContainText(/Effective\s*5/);

      await conflict.getByRole('button', { name: 'Reload', exact: true }).click();
      await expect(fileCardB).toContainText(/Effective\s*5/);

      // Out-of-range values are rejected with the error at the field.
      await input.fill('0');
      await fileCardA.getByRole('button', { name: 'Check & save', exact: true }).click();
      await expect(pageA.getByTestId('configuration-catalog-error')).toContainText('CONFIGURATION_VALUE_INVALID');
      await expect(fileCardA).toContainText(/Effective\s*5/);

      // Previously missing Cognition and Context keys use the same typed owner,
      // persistence and history path as the original file setting.
      const roundsCard = pageA.locator('[data-configuration-key="cognition.interpretation.max_rounds"]');
      await roundsCard.getByRole('spinbutton', { name: 'Interpretation retry limit after failure (including first)', exact: true }).fill('2');
      await roundsCard.getByRole('button', { name: 'Check & save', exact: true }).click();
      await expect(roundsCard).toContainText(/Effective\s*2/);

      const contextItemsCard = pageA.locator('[data-configuration-key="context.max_items"]');
      await contextItemsCard.getByRole('spinbutton', { name: 'Maximum Context items', exact: true }).fill('12');
      await contextItemsCard.getByRole('button', { name: 'Check & save', exact: true }).click();
      await expect(contextItemsCard).toContainText(/Effective\s*12/);
      await contextItemsCard.getByRole('button', { name: 'Show history', exact: true }).click();
      await expect(contextItemsCard.getByText(/Accepted/)).toBeVisible();
      await expect(contextItemsCard).toContainText(/Auto\s*→\s*12/);

      await pageA.reload();
      await expect(pageA.locator('[data-configuration-key="cognition.interpretation.max_rounds"]')).toContainText(/Effective\s*2/);
      await expect(pageA.locator('[data-configuration-key="context.max_items"]')).toContainText(/Effective\s*12/);
      if (process.platform !== 'win32') {
        await contextA.close();
        await contextB.close();
      }
    },
    process.platform === 'win32' ? [() => contextB?.close(), () => contextA.close()] : [],
  );
});

test('Settings saves the LLM candidate and never echoes the secret', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      await navigateTo(page, '/settings');
      await openModelConfiguration(page);
      const card = page.getByTestId('model-profile-llm');

      await card.getByRole('textbox', { name: 'Endpoint URL', exact: true }).fill('https://models.example.com/v1/chat/completions');
      await card.getByRole('textbox', { name: 'Model ID', exact: true }).fill('qwen3-synthetic');
      await card.getByRole('combobox', { name: 'Credential action', exact: true }).selectOption('set');
      const secret = 'sk-e2e-synthetic-secret-9f8e7d6c';
      await card.getByRole('textbox', { name: 'New credential (stored in isolated E2E credential broker only)', exact: true }).fill(secret);
      await card.getByRole('button', { name: 'Save candidate', exact: true }).click();

      await expect(card.getByText('Candidate saved.', { exact: true })).toBeVisible();
      await expect(card.getByText(/Destination: models\.example\.com:443/)).toBeVisible();
      await expect(card.getByText(/Profile generation: 1/)).toBeVisible();

      // The secret never appears anywhere on the page after saving.
      await expect(page.getByText(secret)).toHaveCount(0);
      await expect(card.getByText(/Set \(fingerprint sha256:/)).toBeVisible();

      await page.reload();
      await openModelConfiguration(page);
      await expect(page.getByTestId('model-profile-llm').getByText(/Set \(fingerprint sha256:/)).toBeVisible();
      await expect(page.getByText(secret)).toHaveCount(0);
      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});
