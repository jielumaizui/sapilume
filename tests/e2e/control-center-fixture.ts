import { chromium, expect, test as base, type Page } from '@playwright/test';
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

export let dataDir: string;
export let canonicalUrl: string;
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

export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createTcpServer();
    server.listen(0, '127.0.0.1', () => {
      const free = (server.address() as AddressInfo).port;
      server.close(() => resolvePort(free));
    });
    server.on('error', reject);
  });
}

export async function startCoreInstance(explicitPort?: number): Promise<void> {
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

export async function stopCoreInstance(): Promise<void> {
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

export async function openControlCenter(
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

export async function htmlLang(page: Page): Promise<string> {
  return page.locator('html').getAttribute('lang').then((value) => value ?? '');
}

export async function expectNoSeriousAccessibilityViolations(page: Page, label: string): Promise<void> {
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

export async function navigateTo(page: Page, path: '/' | '/sources' | '/workshop' | '/hive' | '/agents' | '/data-privacy' | '/settings' | '/system') {
  await page.locator(`nav a[href="${path}"]`).click();
  await expect(page).toHaveURL(new URL(path, canonicalUrl).href);
}

export const LAYOUT_ROUTES = [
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

export async function setInterfaceConfiguration(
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

export async function openReadyControlCenter(page: Page, locale: 'en' | 'zh' = 'en'): Promise<void> {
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

export async function expectGardenHealthy(page: Page): Promise<void> {
  await expect(
    page.getByRole('region', { name: 'System health: Healthy', exact: true }),
  ).toBeVisible();
}

export const test = base.extend<{ controlCenterLifecycle: void }>({
  controlCenterLifecycle: [async ({}, use) => {
    dataDir = mkdtempSync(join(tmpdir(), 'sapilume-e2e-'));
    credentialSocketPath = join(dataDir, 'credential.sock');
    try {
      credentialBroker = spawn(process.execPath, [credentialBrokerScript, credentialSocketPath], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      await waitForProcessMessage(credentialBroker, 'credential-broker-ready');
      await startCoreInstance(await freePort());
      await use();
    } finally {
      await stopCoreInstance();
      if (credentialBroker !== null) {
        const broker = credentialBroker;
        credentialBroker = null;
        const exited = new Promise<void>((resolveExit) => broker.once('exit', () => resolveExit()));
        broker.send?.({ type: 'shutdown' });
        await exited;
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, { auto: true }],
});

export {
  appendGapMarker, chromium, createHttpServer, expect,
  expectFixedGardenHeroLines, expectInspectorGeometry, expectLayoutIntegrity,
  expectResponsiveColumns, routeFetchViaPage,
};
export type { Browser, Page } from '@playwright/test';
