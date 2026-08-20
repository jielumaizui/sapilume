import { expect, test, type Browser, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  historyEventContentCut,
  type ConversationHistoryEvent,
} from '../../apps/core/src/modules/source-evidence/source-conversation-history-contract.js';
import {
  freePort,
  runE2ECleanup,
  shutdownCredentialBroker,
  spawnOwnedE2EProcess,
  TestProcessResourceOwner,
  type ProcessMessage,
  waitForProcessMessage,
} from './process-message';

/**
 * P2-01D E2E: conversation history fidelity, the COMPRESSED preview → confirm
 * gate and UNAVAILABLE ranges through the production browser surface. The
 * harness replaces native I/O with a synthetic
 * ConversationHistoryReader through the composition and seeds the stream via
 * owner APIs inside the Core process (command-worker seed-history); nothing
 * touches the database directly.
 */

let installationRoot: string;
let canonicalUrl: string;
let credentialSocketPath: string;
let credentialBroker: ChildProcess | null = null;
let coreProcess: ChildProcess | null = null;
let processOwner: TestProcessResourceOwner;

const credentialBrokerScript = fileURLToPath(
  new URL('./credential-broker.mjs', import.meta.url),
);
const commandWorkerScript = fileURLToPath(new URL('./command-worker.mjs', import.meta.url));

const HISTORY_EVENTS = {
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
} as const satisfies Record<string, readonly ConversationHistoryEvent[]>;

const HISTORY_FIXTURE = {
  stream: {
    connectorInstallationId: 'e2e-installation',
    surfaceId: 'tui',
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
          ...historyEventContentCut(HISTORY_EVENTS['rollout-0']),
        },
        {
          nativeRangeKey: 'compacted',
          fidelity: 'COMPRESSED',
          missingReason: null,
          compressionSource: 'native compaction marker',
          estimatedLossNote: 'tool outputs folded into the summary',
          plannedEventCount: 1,
          ...historyEventContentCut(HISTORY_EVENTS.compacted),
        },
        {
          nativeRangeKey: 'lost',
          fidelity: 'UNAVAILABLE',
          missingReason: 'native log segment rotated away',
          compressionSource: null,
          estimatedLossNote: null,
          plannedEventCount: 0,
          contentSha256: null,
          contentByteLength: 0,
        },
      ],
      nextCursor: null,
      complete: true,
    },
  ],
  events: HISTORY_EVENTS,
};

async function startCoreInstance(historyFixturePath: string): Promise<void> {
  const child = spawnOwnedE2EProcess(
    processOwner,
    [commandWorkerScript, 'core', installationRoot, credentialSocketPath, String(await freePort())],
    {
      env: {
        ...process.env,
        SAPILUME_NO_AUTO_OPEN: '1',
        SAPILUME_E2E_HISTORY_FIXTURE: historyFixturePath,
      },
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
  const stopped = waitForProcessMessage(child, 'core-stopped');
  const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  child.send?.({ type: 'stop' });
  await stopped;
  await exited;
}

async function openControlCenter(page: Page): Promise<void> {
  const child = spawnOwnedE2EProcess(
    processOwner,
    [commandWorkerScript, 'open', installationRoot, credentialSocketPath],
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
  processOwner = new TestProcessResourceOwner();
  installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-f201d-e2e-'));
  credentialSocketPath = join(installationRoot, 'credential.sock');
  credentialBroker = spawnOwnedE2EProcess(processOwner, [credentialBrokerScript, credentialSocketPath], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await waitForProcessMessage(credentialBroker, 'credential-broker-ready');
  const historyFixturePath = join(installationRoot, 'history-fixture.json');
  writeFileSync(historyFixturePath, JSON.stringify(HISTORY_FIXTURE));
  await startCoreInstance(historyFixturePath);
});

test.afterEach(async () => {
  const broker = credentialBroker;
  credentialBroker = null;
  await runE2ECleanup('P2 conversation history', [
    stopCoreInstance,
    () => shutdownCredentialBroker(broker),
    () => processOwner.close(),
    () => rmSync(installationRoot, { recursive: true, force: true }),
  ]);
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
  const seeded = waitForProcessMessage(coreProcess!, 'history-seeded');
  coreProcess!.send?.({ type: 'seed-history' });
  await seeded;
  await navigateTo(page, '/sources');
  // The catalog now exposes both real adapters. This fixture seeds a Codex
  // stream, so select that actual stream owner instead of relying on catalog
  // order to choose an unrelated Claude Code surface.
  await page.getByRole('region', { name: 'Conversation history', exact: true })
    .getByRole('combobox', { name: 'Agent', exact: true })
    .selectOption({ label: 'Codex' });

  // The one top-level history panel lists registered streams independently of
  // whether their conversation Source has already been imported.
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
