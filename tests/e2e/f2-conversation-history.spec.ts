import { expect, test, type Browser, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * P2-01D E2E: conversation history fidelity, the COMPRESSED preview → confirm
 * gate and UNAVAILABLE ranges through the production browser surface. There is
 * no production reader yet, so the harness injects a synthetic
 * ConversationHistoryReader through the composition and seeds the stream via
 * owner APIs inside the Core process (command-worker seed-history); nothing
 * touches the database directly.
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
  historyStreamId?: string;
  error?: { code?: string; message: string };
}

const HISTORY_FIXTURE = {
  stream: {
    connectorInstallationId: 'e2e-installation',
    surfaceId: 'native-tui',
    nativeSessionId: 'e2e-session',
  },
  liveEvents: [
    {
      nativeTurnId: 'turn-live',
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload: 'live prompt from e2e',
      occurredAtMs: 10,
    },
  ],
  pages: [
    {
      ranges: [
        {
          nativeRangeKey: 'rollout-0',
          fidelity: 'ORIGINAL_COMPLETE',
          missingReason: null,
          compressionSource: null,
          estimatedLossNote: null,
          plannedEventCount: 2,
        },
        {
          nativeRangeKey: 'compacted',
          fidelity: 'COMPRESSED',
          missingReason: null,
          compressionSource: 'native compaction marker',
          estimatedLossNote: 'tool outputs folded into the summary',
          plannedEventCount: 1,
        },
        {
          nativeRangeKey: 'lost',
          fidelity: 'UNAVAILABLE',
          missingReason: 'native log segment rotated away',
          compressionSource: null,
          estimatedLossNote: null,
          plannedEventCount: 0,
        },
      ],
      nextCursor: null,
      complete: true,
    },
  ],
  events: {
    'rollout-0': [
      {
        nativeTurnId: 'turn-0',
        eventKind: 'USER_PROMPT_SUBMITTED',
        payload: 'older prompt from history',
        occurredAtMs: 1,
        stopCycle: null,
      },
      {
        nativeTurnId: 'turn-0',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'older answer from history',
        occurredAtMs: 2,
        stopCycle: 1,
      },
    ],
    compacted: [
      {
        nativeTurnId: 'turn-summary',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'native summary of the compacted span',
        occurredAtMs: 3,
        stopCycle: 1,
      },
    ],
  },
};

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

async function startCoreInstance(historyFixturePath: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [commandWorkerScript, 'core', dataDir, credentialSocketPath, String(await freePort())],
    {
      env: {
        ...process.env,
        SAPILUME_NO_AUTO_OPEN: '1',
        SAPILUME_E2E_NO_CODEX_PROBE: '1',
        SAPILUME_E2E_HISTORY_FIXTURE: historyFixturePath,
      },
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
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-f201d-e2e-'));
  mkdirSync(dataDir, { recursive: true });
  credentialSocketPath = join(dataDir, 'credential.sock');
  credentialBroker = spawn(process.execPath, [credentialBrokerScript, credentialSocketPath], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await waitForProcessMessage(credentialBroker, 'credential-broker-ready');
  const historyFixturePath = join(dataDir, 'history-fixture.json');
  writeFileSync(historyFixturePath, JSON.stringify(HISTORY_FIXTURE));
  await startCoreInstance(historyFixturePath);
  const seeded = waitForProcessMessage(coreProcess!, 'history-seeded');
  coreProcess!.send?.({ type: 'seed-history' });
  await seeded;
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

test('conversation history fidelity and the compressed gate are honest in the browser', async ({
  browser,
}: {
  browser: Browser;
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/sources');

  // The seeded live turn is an ordinary conversation Source.
  const row = page.getByRole('button', { name: /AGENT_CONVERSATION/ });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();

  // The history block lists every registered range with its honest fidelity.
  const originalRange = page.getByTestId('history-range-rollout-0');
  const compressedRange = page.getByTestId('history-range-compacted');
  const unavailableRange = page.getByTestId('history-range-lost');
  await expect(originalRange).toBeVisible({ timeout: 30_000 });
  await expect(originalRange).toContainText('Original (complete)');
  await expect(originalRange).toContainText('Pending import');
  await expect(compressedRange).toContainText('Compressed');
  await expect(compressedRange).toContainText('Awaiting confirmation');
  await expect(unavailableRange).toContainText('Unavailable');
  await expect(unavailableRange).toContainText('Skipped (unavailable)');
  await expect(unavailableRange).toContainText('native log segment rotated away');
  // UNAVAILABLE never offers an import action.
  await expect(unavailableRange.getByRole('button')).toHaveCount(0);

  // ORIGINAL ranges import on command through the MAINTENANCE lane.
  await originalRange.getByRole('button', { name: 'Import this range', exact: true }).click();
  await expect(originalRange).toContainText('Imported', { timeout: 30_000 });
  await expect(originalRange).toContainText('events 2/2');

  // COMPRESSED ranges only import through the preview → confirm gate; the
  // dialog shows every display fact and the honest no-content-before-confirm
  // copy.
  await compressedRange.getByRole('button', { name: 'Review compressed import', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Confirm compressed history import', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('reads and shows no range content before you confirm');
  await expect(dialog).toContainText('native compaction marker');
  await expect(dialog).toContainText('tool outputs folded into the summary');
  await expect(dialog).toContainText('e2e-session');
  await dialog.getByRole('button', { name: 'Confirm compressed import', exact: true }).click();
  await expect(compressedRange).toContainText('Imported', { timeout: 30_000 });
  // The fidelity stays honestly COMPRESSED after the confirmed import.
  await expect(compressedRange).toContainText('Compressed');
  await expect(compressedRange).toContainText('events 1/1');
  await context.close();
});
