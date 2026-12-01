import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { test as base, chromium, expect, type Page } from '@playwright/test';
import { appendAgentConnectorGapMarker } from '@sapilume/agent-connector-bridge/gap-diagnostics';
import { routeFetchViaPage } from './browser-fetch';
import { credentialSocketPathFor } from './credential-socket-path';
import { expectFixedGardenHeroLines, expectInspectorGeometry, expectLayoutIntegrity, expectResponsiveColumns } from './layout-audit';
import {
  freePort,
  type ProcessMessage,
  runE2EWithCleanup,
  shutdownCoreProcess,
  shutdownCredentialBroker,
  spawnOwnedE2EProcess,
  TestProcessResourceOwner,
  waitForLauncherOpen,
  waitForProcessExit,
  waitForProcessMessage,
} from './process-message';

export let dataDir: string;
export let canonicalUrl: string;
export let codexHome: string;
let installationRoot: string;
let runtimeRoot: string;
let credentialSocketPath: string;
let credentialBroker: ChildProcess | null = null;
let coreProcess: ChildProcess | null = null;
let processOwner: TestProcessResourceOwner;
const isolatedCodexInstallationId = 'sapilume-control-center-e2e-codex';

/** Creates a vNext Codex producer record through the shared bridge owner. */
function appendGapMarker(targetDataDir: string, marker: { readonly eventKind: string; readonly errorCode: string }): boolean {
  return appendAgentConnectorGapMarker(targetDataDir, {
    agentType: 'codex',
    source: 'codex-hook-bridge',
    eventKind: marker.eventKind,
    errorCode: marker.errorCode,
  });
}

const credentialBrokerScript = fileURLToPath(new URL('./credential-broker.mjs', import.meta.url));
const commandWorkerScript = fileURLToPath(new URL('./command-worker.mjs', import.meta.url));
const connectorBridgeWorkerScript = fileURLToPath(new URL('./connector-bridge-worker.mjs', import.meta.url));

export async function startCoreInstance(explicitPort?: number): Promise<void> {
  const child = spawnOwnedE2EProcess(
    processOwner,
    [commandWorkerScript, 'core', installationRoot, credentialSocketPath, ...(explicitPort === undefined ? [] : [String(explicitPort)])],
    {
      env: {
        ...process.env,
        SAPILUME_NO_AUTO_OPEN: '1',
        SAPILUME_E2E_CODEX_INSTALLATION_ID: isolatedCodexInstallationId,
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    },
  );
  const result = await waitForProcessMessage(child, 'core-ready', ['browser-open']);
  if (result.canonicalUrl === undefined || result.dataDir === undefined || result.runtimeRoot === undefined) {
    throw new Error('Core command process did not return its canonical URL, active data directory and runtime root');
  }
  coreProcess = child;
  canonicalUrl = result.canonicalUrl;
  dataDir = result.dataDir;
  runtimeRoot = result.runtimeRoot;
}

export async function runCodexHook(payload: Record<string, unknown>, bridgeRequestId: string): Promise<Record<string, unknown>> {
  const child = spawnOwnedE2EProcess(processOwner, [connectorBridgeWorkerScript, 'hook', runtimeRoot, credentialSocketPath, codexHome, bridgeRequestId], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdin?.end(`${JSON.stringify(payload)}\n`);
  await waitForProcessExit(child, 'Codex hook bridge');
  if (process.platform === 'win32') expect(await processOwner.waitForChildClose(child, 2_000), 'Hook stdio did not close').toBe(true);
  expect(child.exitCode, stderr).toBe(0);
  expect(stderr).not.toContain('sapilume-codex hook:');
  const line = stdout.trim().split('\n').at(-1);
  if (line === undefined) throw new Error(`Hook emitted no response: ${stderr}`);
  return JSON.parse(line) as Record<string, unknown>;
}

export async function stopCoreInstance(): Promise<void> {
  const child = coreProcess;
  if (child === null) {
    return;
  }
  coreProcess = null;
  await shutdownCoreProcess(child);
}

export async function crashCoreInstance(): Promise<void> {
  const child = coreProcess;
  if (child === null) throw new Error('Core is not running');
  const exited = waitForProcessExit(child, 'Core abrupt termination', 5_000);
  if (!child.kill('SIGKILL')) throw new Error('Core abrupt termination was not delivered');
  await exited;
  coreProcess = null;
}

export async function openControlCenter(
  page: Page,
  initialPath: '/' | '/sources' | '/workshop' | '/hive' | '/agents' | '/data-privacy' | '/settings' | '/system' | '/improvements' = '/',
): Promise<void> {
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

export async function htmlLang(page: Page): Promise<string> {
  return page
    .locator('html')
    .getAttribute('lang')
    .then((value) => value ?? '');
}

/** Stable semantic scope for an installed adapter card, independent of catalog order. */
export function agentCard(page: Page, agentType: string) {
  return page.locator(`[data-agent-type="${agentType}"]`);
}

export async function expectNoSeriousAccessibilityViolations(page: Page, label: string): Promise<void> {
  // Axe samples computed contrast at one animation frame. Settle the finite
  // route transition first; motion timing is asserted independently.
  await page.locator('[data-page-stack]').evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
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

export async function navigateTo(
  page: Page,
  path: '/' | '/sources' | '/workshop' | '/hive' | '/agents' | '/data-privacy' | '/settings' | '/system' | '/improvements',
) {
  await page.locator(`nav a[href="${path}"]`).click();
  await expect(page).toHaveURL(new URL(path, canonicalUrl).href);
}

export async function openModelConfiguration(page: Page, locale: 'en' | 'zh' = 'en'): Promise<void> {
  const summary = page.locator('summary').filter({
    hasText: locale === 'zh' ? '配置远程模型并进行合成验证' : 'Configure remote models and verify with synthetic data',
  });
  await expect(summary).toBeVisible();
  if ((await summary.locator('..').getAttribute('open')) === null) await summary.click();
  await expect(page.getByTestId('model-profile-llm')).toBeVisible();
}

export const LAYOUT_ROUTES = [
  { path: '/', heading: { en: 'Lumen Garden', zh: '晨光花园' } },
  { path: '/agents', heading: { en: 'Agents', zh: 'Agent 接入' } },
  { path: '/data-privacy', heading: { en: 'Data & privacy', zh: '数据与隐私' } },
  { path: '/settings', heading: { en: 'Settings', zh: '系统设置' } },
  {
    path: '/system',
    heading: {
      en: 'See the blooms, and listen for the roots.',
      zh: '既看花开几度，也听根系的回音。',
    },
  },
] as const;

export async function setInterfaceConfiguration(
  page: Page,
  locale: 'en' | 'zh',
  theme: 'system' | 'dawn' | 'moon',
  textScale: '100' | '125' | '150' | '200',
  motion: 'system' | 'full' | 'reduced',
): Promise<void> {
  await navigateTo(page, '/settings');
  if ((await htmlLang(page)) !== locale) {
    await page.getByRole('button', { name: locale === 'en' ? 'English' : '中文', exact: true }).click();
  }
  const names = locale === 'en' ? { theme: 'Theme', motion: 'Motion', text: 'Text size' } : { theme: '主题', motion: '动态效果', text: '界面字号' };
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

/** Seeds one real, temporary SourceEvidence payload for portable-archive E2E. */
export async function seedPortableArchiveContent(): Promise<ProcessMessage> {
  const child = coreProcess;
  if (child === null) throw new Error('Core is not running');
  const seeded = waitForProcessMessage(child, 'portable-archive-seeded');
  child.send?.({ type: 'seed-portable-archive' });
  return seeded;
}

/** Seeds three independent exact USER spans plus an isolated synthetic LLM route. */
export async function seedJudgmentProposalEvidence(): Promise<readonly string[]> {
  const child = coreProcess;
  if (child === null) throw new Error('Core is not running');
  const seeded = waitForProcessMessage(child, 'judgment-proposal-seeded');
  child.send?.({ type: 'seed-judgment-proposal' });
  const result = await seeded;
  if (result.sourceIds?.length !== 3) throw new Error('P5 judgment proposal fixture did not return three Sources');
  return result.sourceIds;
}

/** Enables the isolated model route for Web-evidence relevance in the browser chain. */
export async function seedExternalEvidenceModel(): Promise<void> {
  const child = coreProcess;
  if (child === null) throw new Error('Core is not running');
  const seeded = waitForProcessMessage(child, 'external-evidence-model-seeded');
  child.send?.({ type: 'seed-external-evidence-model' });
  await seeded;
}

export async function seedRobotsFetch(holdBody: boolean): Promise<void> {
  const child = coreProcess;
  if (child === null) throw new Error('Core is not running');
  const seeded = waitForProcessMessage(child, 'robots-fetch-seeded');
  child.send?.({ type: 'seed-robots-fetch', holdBody });
  await seeded;
}

export function waitForRobotsFetchEvent(type: 'robots-response' | 'robots-fetch-body' | 'robots-fetch-aborted'): Promise<ProcessMessage> {
  const child = coreProcess;
  if (child === null) throw new Error('Core is not running');
  return waitForProcessMessage(child, type);
}

export async function expectGardenHealthy(page: Page): Promise<void> {
  await expect(page.getByRole('region', { name: 'System health: Healthy', exact: true })).toBeVisible();
}

export const test = base.extend<{ controlCenterLifecycle: void }>({
  controlCenterLifecycle: [
    async ({}, use) => {
      processOwner = new TestProcessResourceOwner();
      installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-e2e-'));
      credentialSocketPath = credentialSocketPathFor(installationRoot);
      await runE2EWithCleanup('Control Center fixture', async () => {
        codexHome = join(installationRoot, 'profiles', 'codex');
        mkdirSync(codexHome, { recursive: true });
        writeFileSync(join(codexHome, 'installation_id'), `${isolatedCodexInstallationId}\n`);
        credentialBroker = spawnOwnedE2EProcess(processOwner, [credentialBrokerScript, credentialSocketPath], {
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        await waitForProcessMessage(credentialBroker, 'credential-broker-ready');
        await startCoreInstance(await freePort());
        await use();
      }, [
        stopCoreInstance,
        () => {
          const broker = credentialBroker;
          credentialBroker = null;
          return shutdownCredentialBroker(broker);
        },
        () => processOwner.close(),
        () => rmSync(installationRoot, { recursive: true, force: true }),
      ]);
    },
    { auto: true },
  ],
});

export type { Browser, Page } from '@playwright/test';
export {
  appendGapMarker,
  chromium,
  createHttpServer,
  expect,
  expectFixedGardenHeroLines,
  expectInspectorGeometry,
  expectLayoutIntegrity,
  expectResponsiveColumns,
  freePort,
  routeFetchViaPage,
};
