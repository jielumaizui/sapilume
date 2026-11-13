import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { SOURCE_DELETE_STATUS_ROUTE } from '../../apps/control-center/src/api/sources-client';
import type { CognitionDetailResponse } from '../../apps/core/src/adapters/loopback-http/contracts/hive.js';
import { routeFetchViaPage } from './browser-fetch';
import { openModelConfiguration } from './control-center-fixture';
import { credentialSocketPathFor } from './credential-socket-path';
import {
  closeLoopbackServer,
  freePort,
  listenOnLoopback,
  runE2ECleanup,
  runE2EWithCleanup,
  shutdownCoreProcess,
  shutdownCredentialBroker,
  spawnOwnedE2EProcess,
  TestProcessResourceOwner,
  waitForLauncherOpen,
  waitForProcessExit,
  waitForProcessMessage,
} from './process-message';

let dataDir: string, runtimeRoot: string, installationRoot: string;
let canonicalUrl: string;
let credentialSocketPath: string;
let codexHome: string, isolatedWorkDir: string;
let credentialBroker: ChildProcess | null = null;
let coreProcess: ChildProcess | null = null;
let processOwner: TestProcessResourceOwner;
const credentialBrokerScript = fileURLToPath(new URL('./credential-broker.mjs', import.meta.url));
const commandWorkerScript = fileURLToPath(new URL('./command-worker.mjs', import.meta.url));
// Test-only TLS exercises the same remote model transport; it neither replaces isolated evidence nor reads user content.
// Responses echo only the bounded request window supplied by Core.
const E2E_TLS_IDENTITY = {
  cert: readFileSync(new URL('../../apps/core/test-fixtures/loopback-https/cert.pem', import.meta.url), 'utf8'),
  key: readFileSync(new URL('../../apps/core/test-fixtures/loopback-https/key.pem', import.meta.url), 'utf8'),
};
const connectorBridgeWorkerScript = fileURLToPath(new URL('./connector-bridge-worker.mjs', import.meta.url));
const isolatedCodexInstallationId = 'sapilume-e2e-codex-installation';

async function startCoreInstance(explicitPort?: number): Promise<void> {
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
  if (result.canonicalUrl === undefined || result.dataDir === undefined || result.runtimeRoot === undefined)
    throw new Error('Core command process did not return its canonical URL, active data directory and runtime root');
  coreProcess = child;
  canonicalUrl = result.canonicalUrl;
  dataDir = result.dataDir;
  runtimeRoot = result.runtimeRoot;
}

async function runHook(payload: Record<string, unknown>, bridgeRequestId: string): Promise<Record<string, unknown>> {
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
  await waitForProcessExit(child, 'Hook bridge');
  if (process.platform === 'win32') expect(await processOwner.waitForChildClose(child, 2_000), 'Hook stdio did not close').toBe(true);
  expect(child.exitCode, stderr).toBe(0);
  expect(stderr).not.toContain('sapilume-codex hook:');
  const line = stdout.trim().split('\n').at(-1);
  if (line === undefined) throw new Error(`Hook emitted no response: ${stderr}`);
  return JSON.parse(line) as Record<string, unknown>;
}

function promptPayload(turnId: string, prompt: string): Record<string, unknown> {
  return {
    session_id: 'sapilume-e2e-native-session',
    turn_id: turnId,
    transcript_path: join(codexHome, 'unused-transcript.jsonl'),
    cwd: isolatedWorkDir,
    hook_event_name: 'UserPromptSubmit',
    model: 'synthetic-e2e',
    permission_mode: 'default',
    prompt,
  };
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

async function reloadAndWaitForRead(page: Page, pathname: string): Promise<void> {
  await Promise.all([page.waitForResponse((candidate) => new URL(candidate.url()).pathname === pathname && candidate.status() === 200), page.reload()]);
  await expect(page.getByText('Opening page…', { exact: true })).toHaveCount(0);
}
class ModelContractServer {
  readonly recordedSpanCounts: number[] = [];
  private server: Server | null = null;
  baseUrl = '';

  async start(): Promise<void> {
    this.server = createHttpServer(E2E_TLS_IDENTITY, (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const payload = JSON.parse(body.messages.find((message) => message.role === 'user')?.content ?? '{}') as {
          triggerKind: string;
          windowBoundaryConstraint?: 'MAY_CLOSE' | 'MUST_KEEP_OPEN';
          spans: Array<{ spanId: string; sourceRevisionId: string }>;
        };
        this.recordedSpanCounts.push(payload.spans.length);
        const firstSpan = payload.spans[0];
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-e2e-distill',
            object: 'chat.completion',
            model: 'qwen3-synthetic',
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
                        applicability: {
                          summary: 'global synthetic evidence',
                          activities: ['distillation'],
                          objects: ['source evidence'],
                          toolsTechnologies: [],
                          environments: [],
                          audiences: [],
                        },
                        allowedInfluence: ['RETRIEVAL'],
                        temporalValidity: { kind: 'STANDING' },
                        assertionStatus: 'AUTO_DERIVED',
                        confidence: 0.9,
                        rationaleSummary: 'Directly supported by the cited span.',
                        relations: [],
                      },
                    ],
                    ...(payload.triggerKind === 'AUTOMATIC_WINDOW'
                      ? {
                          windowContentResult: { kind: 'PROPOSED' },
                          windowBoundaryReview:
                            payload.windowBoundaryConstraint === undefined
                              ? null
                              : {
                                  decision: payload.windowBoundaryConstraint === 'MAY_CLOSE' ? 'CLOSE' : 'KEEP_OPEN',
                                  reasonCode: payload.windowBoundaryConstraint === 'MAY_CLOSE' ? 'NATIVE_TURN_COMPLETE' : 'PARTIAL_NATIVE_TURN',
                                  openClaimSpanIds: [],
                                  revisitTrigger: null,
                                },
                        }
                      : {}),
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          }),
        );
      });
    });
    const port = await listenOnLoopback(this.server);
    this.baseUrl = `https://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    await closeLoopbackServer(server);
  }
}

async function activateSyntheticModel(page: Page, contract: ModelContractServer, grantInterpretation = true): Promise<void> {
  await navigateTo(page, '/settings');
  await openModelConfiguration(page);
  const card = page.getByTestId('model-profile-llm');
  await card.getByRole('textbox', { name: 'Endpoint URL', exact: true }).fill(`${contract.baseUrl}/v1/chat/completions`);
  await card.getByRole('textbox', { name: 'Model ID', exact: true }).fill('qwen3-synthetic');
  await card.getByRole('combobox', { name: 'Credential action', exact: true }).selectOption('clear');
  await card.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await expect(card.getByText('Candidate saved.', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(card.getByText('Synthetic smoke passed; ready to activate.', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(card.getByText('Profile activated.', { exact: true })).toBeVisible();
  if (grantInterpretation) {
    await card.getByRole('button', { name: 'Grant interpretation', exact: true }).click();
    await expect(card.getByRole('button', { name: 'Grant interpretation', exact: true })).toHaveCount(0);
  }
}

test.beforeEach(async () => {
  processOwner = new TestProcessResourceOwner();
  installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-f106-e2e-'));
  codexHome = join(installationRoot, 'codex-home');
  isolatedWorkDir = join(installationRoot, 'isolated-work');
  for (const path of [codexHome, isolatedWorkDir]) mkdirSync(path, { recursive: true });
  writeFileSync(join(codexHome, 'installation_id'), `${isolatedCodexInstallationId}\n`);
  credentialSocketPath = credentialSocketPathFor(installationRoot);
  credentialBroker = spawnOwnedE2EProcess(processOwner, [credentialBrokerScript, credentialSocketPath], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await waitForProcessMessage(credentialBroker, 'credential-broker-ready');
  await startCoreInstance(await freePort());
});

test('two stateless current-contract bridge processes compose through Core, SQLite and Context across restart', async ({ browser }: { browser: Browser }) => {
  test.setTimeout(90_000);
  const contract = new ModelContractServer();
  let context: BrowserContext | null = null;
  await runE2EWithCleanup('bridge composition model contract', async () => {
    await contract.start();
    context = await browser.newContext({ locale: 'en-US' });
    const page = await context.newPage();
    await openReadyControlCenter(page);

    await navigateTo(page, '/data-privacy');
    const captureCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'New conversation capture', exact: true }) });
    const contextCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Context delivery', exact: true }) });
    await captureCard.getByRole('button', { name: 'Turn on', exact: true }).click();
    await contextCard.getByRole('button', { name: 'Codex · Turn on', exact: true }).click();
    await expect(captureCard.getByText('On', { exact: true })).toBeVisible();
    await expect(contextCard.getByText('On', { exact: true })).toBeVisible();
    await activateSyntheticModel(page, contract);

    const evidenceText = 'Bridge composition evidence alpha-7391 remains globally addressable.';
    const firstPayload = promptPayload('bridge-turn-1', evidenceText);
    expect(await runHook(firstPayload, 'hook-bridge-request-1')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: expect.stringMatching(/^\[Sapilume control\] runId=[0-9a-f-]+; baseExposureId=[0-9a-f-]+; tool=request_run_context$/u),
      },
    });

    await navigateTo(page, '/sources');
    await page.getByRole('combobox').first().selectOption('AGENT_CONVERSATION');
    const conversationSource = page.getByRole('button', { name: /AGENT_CONVERSATION/ });
    await expect
      .poll(
        async () => {
          await reloadAndWaitForRead(page, '/api/v1/sources');
          return conversationSource.count();
        },
        { timeout: 30_000 },
      )
      .toBe(1);

    const mcpTransport = new StdioClientTransport({
      command: process.execPath,
      args: [connectorBridgeWorkerScript, 'mcp', runtimeRoot, credentialSocketPath, codexHome],
      cwd: isolatedWorkDir,
      stderr: 'pipe',
    });
    let mcpClosed = false;
    if (process.platform === 'win32')
      mcpTransport.onclose = () => {
        mcpClosed = true;
      };
    const mcp = new Client({ name: 'sapilume-e2e-client', version: '1.0.0' });
    await runE2EWithCleanup(
      'MCP session',
      async () => {
        try {
          await mcp.connect(mcpTransport);
          const status = await mcp.callTool({ name: 'connector_status', arguments: {} });
          expect(status.structuredContent).toMatchObject({ contractVersion: 17, binding: 'active' });
          const submitted = await mcp.callTool({
            name: 'cognition_command',
            arguments: {
              operation: 'REMEMBER',
              commandText: 'Remember this exact bridge-composition evidence.',
              exactQuote: evidenceText,
              idempotencyKey: 'bridge-composition-remember-1',
            },
          });
          expect(submitted.isError, JSON.stringify(submitted.content)).toBeUndefined();
          const receipt = submitted.structuredContent as {
            outcome: 'FINAL' | 'PROCESSING';
            operationId: string | null;
            finalResult: string | null;
            cognitionId: string | null;
          };
          let finalReceipt = receipt;
          if (receipt.outcome === 'PROCESSING') {
            expect(receipt.operationId).not.toBeNull();
            await expect
              .poll(
                async () => {
                  const polled = await mcp.callTool({
                    name: 'cognition_command_status',
                    arguments: { operationId: receipt.operationId },
                  });
                  finalReceipt = polled.structuredContent as typeof finalReceipt;
                  return finalReceipt.outcome;
                },
                { timeout: 30_000 },
              )
              .toBe('FINAL');
          }
          expect(finalReceipt).toMatchObject({
            outcome: 'FINAL',
            finalResult: expect.stringMatching(/^SAVED/u),
            cognitionId: expect.any(String),
          });
          const replayed = await mcp.callTool({
            name: 'cognition_command',
            arguments: {
              operation: 'REMEMBER',
              commandText: 'Remember this exact bridge-composition evidence.',
              exactQuote: evidenceText,
              idempotencyKey: 'bridge-composition-remember-1',
            },
          });
          expect(replayed.isError, JSON.stringify(replayed.content)).toBeUndefined();
          expect(replayed.structuredContent).toMatchObject({
            outcome: 'FINAL',
            cognitionId: finalReceipt.cognitionId,
          });
        } finally {
          if (process.platform !== 'win32') await mcp.close();
        }
      },
      process.platform === 'win32' ? [() => mcp.close(), () => expect.poll(() => mcpClosed, { timeout: 2_000 }).toBe(true)] : [],
    );

    let deliveredContext = '';
    let contextTurn = 0;
    await expect
      .poll(
        async () => {
          contextTurn += 1;
          const response = await runHook(
            promptPayload(`bridge-context-turn-${contextTurn}`, 'Use Synthetic E2E distill statement for this task.'),
            `hook-context-request-${contextTurn}`,
          );
          deliveredContext = (response.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? '';
          return deliveredContext;
        },
        { timeout: 30_000 },
      )
      .toContain('Synthetic E2E distill statement.');

    // The same cognition formed from the captured native user evidence is
    // visible in the actual UI, independently of the Agent handoff receipt.
    await navigateTo(page, '/hive');
    const formedCognition = page.getByRole('button', { name: /Synthetic E2E distill statement\./ });
    await expect(formedCognition).toBeVisible();
    await formedCognition.click();
    await expect(page.getByRole('dialog', { name: 'Cognition Hive' })).toBeVisible();
    await page.getByRole('button', { name: 'Close details', exact: true }).click();

    await navigateTo(page, '/data-privacy');
    const stopSection = page.getByRole('heading', { name: 'Stop runs', exact: true }).locator('xpath=ancestor::section[1]');
    const stoppedRun = stopSection
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: 'Request stop', exact: true }) })
      .first();
    const stoppedRunIdentity = await stoppedRun.locator('p').first().textContent();
    expect(stoppedRunIdentity).toMatch(/^[^·]+ · [0-9a-f-]+$/u);
    await stoppedRun.getByRole('button', { name: 'Request stop', exact: true }).click();
    await expect(
      stoppedRun.getByText("This Agent connector observes run boundaries but cannot interrupt active work. Stop it in the Agent's native surface.", {
        exact: true,
      }),
    ).toBeVisible();

    await navigateTo(page, '/sources');
    await page.reload();
    await conversationSource.click();
    const sourceInspector = page.getByRole('dialog', { name: 'Sources' });
    const revisionBeforeReplay = await sourceInspector.locator('dd').first().textContent();
    await sourceInspector.getByRole('button', { name: 'Close details', exact: true }).click();

    await stopCoreInstance();
    await startCoreInstance();
    expect(await runHook(firstPayload, 'hook-bridge-request-after-restart')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: expect.stringMatching(/^\[Sapilume control\] runId=[0-9a-f-]+; baseExposureId=[0-9a-f-]+; tool=request_run_context$/u),
      },
    });
    await page.reload();
    await conversationSource.click();
    await expect(sourceInspector.locator('dd').first()).toHaveText(revisionBeforeReplay ?? '');
    await sourceInspector.getByRole('button', { name: 'Close details', exact: true }).click();

    await navigateTo(page, '/data-privacy');
    if (stoppedRunIdentity === null) throw new Error('Stopped Run identity was not rendered');
    const restoredStopSection = page.getByRole('heading', { name: 'Stop runs', exact: true }).locator('xpath=ancestor::section[1]');
    const restoredStoppedRun = restoredStopSection.getByRole('listitem').filter({ hasText: stoppedRunIdentity });
    await expect(restoredStoppedRun).toHaveCount(1);
    await expect(restoredStoppedRun.getByRole('button', { name: 'Request stop', exact: true })).toBeVisible();
    await expect(
      restoredStoppedRun.getByText("This Agent connector observes run boundaries but cannot interrupt active work. Stop it in the Agent's native surface.", {
        exact: true,
      }),
    ).toBeVisible();
  }, [() => context?.close(), () => contract.stop()]);
});

test.afterEach(async () => {
  const broker = credentialBroker;
  credentialBroker = null;
  await runE2ECleanup('F1 cognition loop', [
    stopCoreInstance,
    () => shutdownCredentialBroker(broker),
    () => processOwner.close(),
    () => rmSync(installationRoot, { recursive: true, force: true }),
  ]);
});

test('import & distill enqueues the real chunked operation and Diagnostics shows honest coverage', async ({ browser }: { browser: Browser }) => {
  const contract = new ModelContractServer();
  let context: BrowserContext | null = null;
  await runE2EWithCleanup('import and distill model contract', async () => {
    await contract.start();
    context = await browser.newContext({ locale: 'en-US' });
    const page = await context.newPage();
    await openReadyControlCenter(page);

    await activateSyntheticModel(page, contract);

    await navigateTo(page, '/data-privacy');
    const text = Array.from({ length: 6 }, (_, index) => `# section ${index}\n\nsynthetic paragraph ${index} 世界`).join('\n\n');
    const filePath = join(dataDir, 'synthetic-distill.md');
    writeFileSync(filePath, text);
    await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(filePath);
    await page.getByTestId('file-import-mode-distill').check();
    await page.getByRole('button', { name: 'Import this file', exact: true }).click();
    const result = page.getByTestId('file-import-result');
    await expect(result).toBeVisible();
    await expect(page.getByTestId('file-import-distill-queued')).toBeVisible();

    // The background lane runs the real chunked windows; Diagnostics reports
    // them in plain language (covered ≥ 1, failed = 0, nothing pending).
    await navigateTo(page, '/system');
    const cognitionCard = page.getByRole('heading', { name: 'Cognition work', exact: true }).locator('xpath=ancestor::section[1]');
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
    expect(Math.max(...contract.recordedSpanCounts)).toBeLessThanOrEqual(32);
  }, [() => context?.close(), () => contract.stop()]);
});

test('an active verified model without the exact remote grant blocks before body egress', async ({ browser }: { browser: Browser }) => {
  const contract = new ModelContractServer();
  let context: BrowserContext | null = null;
  await runE2EWithCleanup('permission-gated model contract', async () => {
    await contract.start();
    context = await browser.newContext({ locale: 'en-US' });
    const page = await context.newPage();
    await openReadyControlCenter(page);
    await activateSyntheticModel(page, contract, false);
    expect(contract.recordedSpanCounts).toEqual([2]);

    await navigateTo(page, '/data-privacy');
    const filePath = join(dataDir, 'permission-gated-distill.md');
    writeFileSync(filePath, '# gated\n\nNo real model body may leave without the exact grant.');
    await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(filePath);
    await page.getByTestId('file-import-mode-distill').check();
    await page.getByRole('button', { name: 'Import this file', exact: true }).click();
    await expect(page.getByTestId('file-import-distill-queued')).toBeVisible();

    await navigateTo(page, '/workshop');
    await expect
      .poll(
        async () => {
          await reloadAndWaitForRead(page, '/api/v1/cognition-operations');
          return page.getByText('Permission required', { exact: true }).count();
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0);
    expect(contract.recordedSpanCounts).toEqual([2]);
  }, [() => context?.close(), () => contract.stop()]);
});

test('direct cognition actions keep Source evidence, avoid a model call and show the withdrawn result honestly', async ({ browser }: { browser: Browser }) => {
  test.setTimeout(120_000);
  const contract = new ModelContractServer();
  let context: BrowserContext | null = null;
  let releaseCommandResponse: (() => void) | undefined;
  await runE2EWithCleanup('direct cognition model contract', async () => {
    await contract.start();
    context = await browser.newContext({ locale: 'en-US' });
    const page = await context.newPage();
    await openReadyControlCenter(page);

    // Seed one real Cognition through the normal model path. The later actions
    // are deliberately browser commands on that immutable current head.
    await activateSyntheticModel(page, contract);

    await navigateTo(page, '/data-privacy');
    const filePath = join(dataDir, 'direct-actions.md');
    writeFileSync(filePath, '# Direct actions\n\nsource evidence stays after Forget.');
    await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(filePath);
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
          await reloadAndWaitForRead(page, '/api/v1/cognition-hive/tiles');
          return cognitionButton.count();
        },
        { timeout: 30_000 },
      )
      .toBe(1);
    const globalSearch = page.getByRole('search').getByRole('searchbox', { name: 'Global search' });
    await globalSearch.fill('direct');
    await expect(page.getByRole('region', { name: 'Sources', exact: true })).toContainText('direct-actions.md');
    const searchResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === '/api/v1/search' && url.searchParams.get('q') === 'Synthetic E2E';
    });
    await globalSearch.fill('Synthetic E2E');
    const searched = await searchResponse;
    expect(searched.status(), await searched.text()).toBe(200);
    await expect(page.getByRole('region', { name: 'Formation', exact: true })).toBeVisible();
    const cognitionResults = page.getByRole('region', { name: 'Cognition', exact: true });
    await expect(cognitionResults).toContainText('Synthetic E2E distill statement.');
    await cognitionResults.getByRole('button', { name: /Synthetic E2E distill statement\./u }).click();
    await expect(page).toHaveURL(/\/hive\?[^#]*inspect=cognition/u);
    const inspector = page.getByRole('dialog', { name: 'Cognition Hive' });
    await expect(inspector.getByText('Synthetic E2E distill statement.', { exact: true })).toBeVisible();
    await expect(page.locator('[data-app-shell] h2').filter({ hasText: 'Map of content' })).toBeVisible();
    await expect(inspector.getByText('Freshness', { exact: true })).toBeVisible();
    await expect(inspector.getByText('Fresh · 0', { exact: true })).toBeVisible();
    const modelRequestsBeforeDirectActions = contract.recordedSpanCounts.length;

    // The provenance trail is a real, refresh-safe browser-history chain:
    // Hive Cognition -> creating Workshop operation -> exact Source span.
    await inspector.getByRole('button', { name: 'View its creation in Workshop', exact: true }).click();
    await expect(page).toHaveURL(/\/workshop\?[^#]*inspect=cognition-operation/u);
    const workshopInspector = page.getByRole('dialog', { name: 'Cognition Workshop' });
    await workshopInspector.getByLabel('Topic', { exact: true }).fill('E2E cognition topic');
    await workshopInspector.getByRole('button', { name: 'Create and join topic', exact: true }).click();
    await expect(workshopInspector.getByRole('button', { name: 'E2E cognition topic ×' })).toBeVisible();
    await workshopInspector.getByLabel('Collection', { exact: true }).fill('E2E cognition collection');
    await workshopInspector.getByRole('button', { name: 'Create and join collection', exact: true }).click();
    await expect(workshopInspector.getByRole('button', { name: 'E2E cognition collection ×' })).toBeVisible();
    await expect(workshopInspector.getByRole('button', { name: /Open source span 1/u })).toBeVisible();
    await workshopInspector.getByRole('button', { name: /Open source span 1/u }).click();
    await expect(page).toHaveURL(/\/sources\?[^#]*inspect=source[^#]*evidenceSpanId=/u);
    const exactEvidence = page.locator('[data-evidence-span-id][aria-label="Source span referenced by the current cognition"]');
    await expect(exactEvidence).toHaveAttribute('aria-label', 'Source span referenced by the current cognition');
    await expect(exactEvidence).toBeFocused();

    await page.goBack();
    await expect(page).toHaveURL(/\/workshop\?[^#]*inspect=cognition-operation/u);
    await expect(page.getByRole('dialog', { name: 'Cognition Workshop' })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/hive\?[^#]*inspect=cognition/u);
    await expect(inspector).toBeVisible();

    await inspector.getByRole('button', { name: 'Correct', exact: true }).click();
    const correctionDialog = page.getByRole('dialog', { name: 'Correct cognition' });
    const backgroundSearch = page.locator('input[type="search"]');
    await expect(page.locator('[data-app-shell]')).toHaveAttribute('inert', '');
    await expect.poll(() => correctionDialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('/');
    await expect.poll(() => correctionDialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await expect(backgroundSearch).not.toBeFocused();
    await page.keyboard.press('Tab');
    await expect.poll(() => correctionDialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Shift+Tab');
    await expect.poll(() => correctionDialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(correctionDialog).toHaveCount(0);
    await expect(inspector).toBeVisible();
    await expect(page).toHaveURL(/\/hive\?[^#]*inspect=cognition/u);
    await page.keyboard.press('/');
    await expect.poll(() => inspector.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await expect(backgroundSearch).not.toBeFocused();

    await inspector.getByRole('button', { name: 'Correct', exact: true }).click();
    await expect(correctionDialog).toBeVisible();
    await correctionDialog.getByRole('textbox', { name: 'Corrected statement', exact: true }).fill('Corrected direct-action cognition.');
    const commandResponseHeld = new Promise<void>((resolve) => {
      releaseCommandResponse = resolve;
    });
    let confirmCommandCommitted!: () => void;
    const commandCommitted = new Promise<void>((resolve) => {
      confirmCommandCommitted = resolve;
    });
    let processingReceipt: Record<string, unknown> | null = null;
    await page.route(
      (url) => url.pathname === '/api/v1/cognition-commands',
      async (route) => {
        // Replay through the page: Node-side route.fetch cannot resolve the
        // canonical *.localhost host on macOS (see browser-fetch.ts).
        const fetched = await routeFetchViaPage(page, route);
        const body = fetched.body as Record<string, unknown>;
        processingReceipt = { ...body, outcome: 'PROCESSING', finalResult: null };
        confirmCommandCommitted();
        await commandResponseHeld;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(processingReceipt),
        });
      },
      { times: 1 },
    );
    let failObservation!: () => void;
    const observationFailed = new Promise<void>((resolve) => {
      failObservation = resolve;
    });
    let receiptReads = 0;
    await page.route(
      (url) => url.pathname.startsWith('/api/v1/cognition-command-receipts/'),
      async (route) => {
        receiptReads += 1;
        if (receiptReads === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'OBSERVATION_TEMPORARILY_FAILED' } }),
          });
          failObservation();
          return;
        }
        if (receiptReads <= 22) {
          if (processingReceipt === null) throw new Error('the command response was not observed');
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(processingReceipt),
          });
          return;
        }
        await route.continue();
      },
    );
    const confirmAction = correctionDialog.getByRole('button', { name: 'Confirm action', exact: true });
    await confirmAction.click();
    await commandCommitted;
    await expect(confirmAction).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(correctionDialog).toBeVisible();
    releaseCommandResponse?.();
    await observationFailed;
    await expect(correctionDialog.getByRole('alert')).toContainText('idempotent receipt');
    expect(await page.evaluate(() => localStorage.getItem('sapilume.cognition-command-resume.v1'))).toContain('CORRECT');
    await page.reload();
    await expect.poll(() => receiptReads, { timeout: 80_000 }).toBeGreaterThan(22);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('sapilume.cognition-command-resume.v1')), { timeout: 10_000 }).toBeNull();
    await expect(correctionDialog).toHaveCount(0);
    await expect(inspector.getByRole('paragraph').filter({ hasText: 'Corrected direct-action cognition.' })).toHaveText('Corrected direct-action cognition.');

    await page.getByRole('button', { name: 'Close details', exact: true }).click();
    await navigateTo(page, '/');
    await page.keyboard.press('/');
    await expect(page.getByRole('searchbox', { name: 'Global search' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Allowed sources: 1. 1 allowed sources' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Candidate cognition: 0. 0 forming proposals' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Active cognition: 1. Traceable & reversible' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Allowed influence: 0. Approved scope only' })).toBeVisible();

    await navigateTo(page, '/hive');
    const moc = page.getByRole('region', { name: 'Map of content', exact: true });
    const mocLoaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/cognition-hive/moc' && response.status() === 200);
    await page.reload();
    await mocLoaded;
    await expect(page.getByText('Opening page…', { exact: true })).toHaveCount(0);
    await expect(moc.getByRole('button', { name: /E2E cognition topic/u })).toHaveCount(1);
    await expect(moc.getByRole('button', { name: /E2E cognition collection/u })).toBeVisible();
    await moc.getByRole('button', { name: /E2E cognition topic/u }).click();
    await moc.getByRole('button', { name: /Corrected direct-action cognition\./ }).click();
    await expect(inspector.getByText('Corrected direct-action cognition.', { exact: true })).toBeVisible();

    await inspector.getByRole('button', { name: 'Forget', exact: true }).click();
    const forgetDialog = page.getByRole('dialog', { name: 'Forget this cognition' });
    await forgetDialog.getByRole('button', { name: 'Confirm forget', exact: true }).click();
    await expect(inspector.getByText('This cognition was withdrawn; its original source and evidence remain.', { exact: true })).toBeVisible();
    expect(contract.recordedSpanCounts).toHaveLength(modelRequestsBeforeDirectActions);

    await page.getByRole('button', { name: 'Close details', exact: true }).click();
    await navigateTo(page, '/sources');
    await page.getByRole('button', { name: /direct-actions\.md/ }).click();
    const sourceInspector = page.getByRole('dialog', { name: 'Sources' });
    await expect(sourceInspector.getByText(/source evidence stays after Forget\./)).toBeVisible();

    // The generation-bound default deletion contract is independent of the
    // Cognition lifecycle: it never invents another withdrawal.
    await sourceInspector.getByRole('button', { name: 'Delete source', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Confirm source deletion' });
    await expect(deleteDialog.getByRole('button', { name: 'Close dialog', exact: true })).toBeEnabled();
    await page.keyboard.press('/');
    await expect.poll(() => deleteDialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(deleteDialog).toHaveCount(0);
    await expect(sourceInspector).toBeVisible();
    await sourceInspector.getByRole('button', { name: 'Delete source', exact: true }).click();
    await expect(deleteDialog).toBeVisible();
    await expect(deleteDialog.locator('dd')).toHaveText(['DELETE_SOURCE_KEEP_COGNITION', 'KEEP_COGNITION', 'DEGRADED_OR_MISSING']);
    await deleteDialog.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
    await expect(sourceInspector.getByText('The source was deleted and every participant completed.', { exact: true })).toBeVisible();
  }, [
    () => {
      if (process.platform === 'win32') releaseCommandResponse?.();
    },
    () => context?.close(),
    () => contract.stop(),
  ]);
});

test('same-kind Inspector navigation isolates entity state and late asynchronous results', async ({ browser }: { browser: Browser }) => {
  test.setTimeout(90_000);
  const latch = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };
  const firstARead = latch();
  const firstAReadStarted = latch();
  const lateExplanation = latch();
  const lateExplanationStarted = latch();
  const lateCommand = latch();
  const lateCommandStarted = latch();
  let context: BrowserContext | null = null;

  await runE2EWithCleanup('same-kind Inspector entity lifetime', async () => {
    context = await browser.newContext({ locale: 'en-US' });
    const page = await context.newPage();
    await openReadyControlCenter(page);

    const detailResponse = (cognitionId: string, statement: string, contextPackId: string): CognitionDetailResponse => ({
      cognitionId,
      cognitiveRevisionId: `revision-${cognitionId}`,
      statement,
      type: 'WorldClaim',
      applicability: { summary: 'Exact test entity', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] },
      allowedInfluence: ['DECISION_SUPPORT'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0,
      assertion: 'AUTO_DERIVED',
      provenanceHealth: 'HEALTHY',
      sourceIds: [],
      createdByOperationId: null,
      evidenceRefs: [],
      contextPackId,
      quality: { freshness: 'FRESH', findings: [], findingCount: 0, findingsTruncated: false, evaluatedAtMs: 1 },
      judgmentStandard: null,
    });
    const navigateWithinSpa = async (path: string) => {
      await page.evaluate((nextPath) => {
        window.history.pushState({}, '', nextPath);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, path);
      await expect(page).toHaveURL(new URL(path, canonicalUrl).href);
    };
    let aReadCount = 0;
    await page.route(
      (url) => url.pathname === '/api/v1/cognitions/cognition-a' || url.pathname === '/api/v1/cognitions/cognition-b',
      async (route) => {
        const cognitionId = new URL(route.request().url()).pathname.endsWith('cognition-a') ? 'cognition-a' : 'cognition-b';
        if (cognitionId === 'cognition-a') {
          aReadCount += 1;
          if (aReadCount === 1) {
            firstAReadStarted.release();
            await firstARead.promise;
          }
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            detailResponse(
              cognitionId,
              cognitionId === 'cognition-a' ? 'A obsolete statement' : 'B current statement',
              cognitionId === 'cognition-a' ? 'pack-a' : 'pack-b',
            ),
          ),
        });
      },
    );
    await page.route(
      (url) => url.pathname === '/api/v1/context-packs/pack-a/explanation',
      async (route) => {
        lateExplanationStarted.release();
        await lateExplanation.promise;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            packId: 'pack-a',
            packIdentity: 'identity-a',
            runId: 'run-a',
            nativeTurnId: 'Late A context turn',
            evaluatedAtMs: 1,
            status: 'FROZEN',
            truncated: false,
            retrievalTrace: {
              evaluatedAtMs: 1,
              cognitionWatermark: '1',
              contextWatermark: 0,
              eligibilityDigest: '0'.repeat(64),
              deletionGeneration: 0,
              eligibleCount: 0,
              rejectionCounts: { DELIVERY_DENIED: 0, INFLUENCE_NOT_RETRIEVAL: 0, NOT_YET_EFFECTIVE: 0, TEMPORALLY_EXPIRED: 0 },
              lexicalCandidateCount: 0,
              lexicalState: 'USED',
              vectorCandidateCount: 0,
              vectorState: 'DISABLED_INDEX',
              vectorReceipt: null,
              relationCandidateCount: 0,
              relationState: 'NOT_USED_NO_SEEDS',
              rerankCandidateCount: 0,
              rerankState: 'DISABLED_PROFILE',
              rerankReceipt: null,
            },
            evidenceAnswer: { kind: 'UNAVAILABLE_HISTORICAL' },
            selectedDecision: null,
            decisions: [],
          }),
        });
      },
    );
    let commandKey = '';
    await page.route(
      (url) => url.pathname === '/api/v1/cognition-commands',
      async (route) => {
        const request = route.request().postDataJSON() as { idempotencyKey: string };
        commandKey = request.idempotencyKey;
        lateCommandStarted.release();
        await lateCommand.promise;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            outcome: 'FINAL',
            operationId: 'operation-a',
            commandId: 'command-a',
            finalResult: 'SAVED',
            cognitionId: 'cognition-a',
            detailCode: null,
            userAction: null,
          }),
        });
      },
    );

    await navigateWithinSpa('/hive?inspect=cognition&cognitionId=cognition-a');
    await firstAReadStarted.promise;
    await navigateWithinSpa('/hive?inspect=cognition&cognitionId=cognition-b');
    const inspector = page.getByRole('dialog', { name: 'Cognition Hive' });
    await expect(inspector.getByText('B current statement', { exact: true })).toBeVisible();
    firstARead.release();
    await expect(inspector.getByText('A obsolete statement', { exact: true })).toHaveCount(0);

    await page.goBack();
    await expect(page).toHaveURL(new URL('/hive?inspect=cognition&cognitionId=cognition-a', canonicalUrl).href);
    await expect(inspector.getByText('A obsolete statement', { exact: true })).toBeVisible();
    await inspector.getByRole('button', { name: 'Show this Context explanation', exact: true }).click();
    await lateExplanationStarted.promise;
    await inspector.getByRole('button', { name: 'Correct', exact: true }).click();
    const correctionDialog = page.getByRole('dialog', { name: 'Correct cognition' });
    await correctionDialog.getByRole('textbox', { name: 'Corrected statement', exact: true }).fill('A local draft');
    await correctionDialog.getByRole('button', { name: 'Confirm action', exact: true }).click();
    await lateCommandStarted.promise;
    expect(commandKey).not.toBe('');
    await navigateWithinSpa('/hive?view=stable&inspect=cognition&cognitionId=cognition-a');
    await expect(correctionDialog.getByRole('textbox', { name: 'Corrected statement', exact: true })).toHaveValue('A local draft');
    await expect(correctionDialog.getByRole('button', { name: 'Confirm action', exact: true })).toBeDisabled();

    await navigateWithinSpa('/hive?inspect=cognition&cognitionId=cognition-b');
    await expect(inspector.getByText('B current statement', { exact: true })).toBeVisible();
    await expect(correctionDialog).toHaveCount(0);
    await page.evaluate(() => {
      const storageKey = 'sapilume.cognition-command-resume.v1';
      const commands = JSON.parse(window.localStorage.getItem(storageKey) ?? '{}') as Record<string, unknown>;
      const currentSessionId = Reflect.get(commands['cognition-a'] ?? {}, 'sessionId');
      if (typeof currentSessionId !== 'string') throw new Error('missing current Cognition command session identity');
      commands['cognition-b'] = {
        action: 'CORRECT',
        commandText: 'B independent command',
        cognitionId: 'cognition-b',
        expectedRevisionId: 'revision-cognition-b',
        idempotencyKey: 'command-key-b',
        sessionId: currentSessionId,
      };
      window.localStorage.setItem(storageKey, JSON.stringify(commands));
    });
    lateExplanation.release();
    lateCommand.release();
    await expect
      .poll(() => page.evaluate(() => Object.keys(JSON.parse(window.localStorage.getItem('sapilume.cognition-command-resume.v1') ?? '{}'))))
      .toEqual(['cognition-b']);
    const storedCommands = await page.evaluate(
      () => JSON.parse(window.localStorage.getItem('sapilume.cognition-command-resume.v1') ?? '{}') as Record<string, unknown>,
    );
    expect(Object.keys(storedCommands)).toEqual(['cognition-b']);
    await expect(inspector.getByText('B current statement', { exact: true })).toBeVisible();
    await expect(inspector.getByText('A obsolete statement', { exact: true })).toHaveCount(0);
    await expect(inspector.getByText('Late A context turn', { exact: false })).toHaveCount(0);
    await expect(inspector.getByText('The cognition was updated.', { exact: true })).toHaveCount(0);
    await page.evaluate(() => window.localStorage.removeItem('sapilume.cognition-command-resume.v1'));

    await page.goBack();
    await expect(page).toHaveURL(new URL('/hive?view=stable&inspect=cognition&cognitionId=cognition-a', canonicalUrl).href);
    await expect(inspector.getByText('A obsolete statement', { exact: true })).toBeVisible();
    await expect(correctionDialog).toHaveCount(0);
    await inspector.getByRole('button', { name: 'Correct', exact: true }).click();
    await expect(correctionDialog.getByRole('textbox', { name: 'Corrected statement', exact: true })).toHaveValue('');
    await correctionDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.goForward();
    await expect(page).toHaveURL(new URL('/hive?inspect=cognition&cognitionId=cognition-b', canonicalUrl).href);
    await expect(inspector.getByText('B current statement', { exact: true })).toBeVisible();
  }, [
    () => {
      firstARead.release();
      lateExplanation.release();
      lateCommand.release();
    },
    () => context?.close(),
  ]);
});

test('Source folders, organization, file update and empty explicit cascade survive the real browser path', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ locale: 'en-US' });
  await runE2EWithCleanup(
    'browser context',
    async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);

      await navigateTo(page, '/data-privacy');
      const originalPath = join(dataDir, 'organized-source.md');
      writeFileSync(originalPath, '# Original\n\nfirst revision evidence');
      await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(originalPath);
      await page.getByRole('button', { name: 'Import this file', exact: true }).click();
      await expect(page.getByTestId('file-import-result')).toBeVisible();

      await navigateTo(page, '/sources');
      const sourceButton = page.getByRole('button', { name: /organized-source\.md/u });
      await expect
        .poll(
          async () => {
            await reloadAndWaitForRead(page, '/api/v1/sources');
            return sourceButton.count();
          },
          { timeout: 30_000 },
        )
        .toBe(1);

      await page.getByLabel('New folder name', { exact: true }).fill('Research');
      await page.getByRole('button', { name: 'New folder', exact: true }).click();
      await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toContainText('Research');
      let deleteStatusReads = 0;
      page.on('request', (request) => {
        const pathname = new URL(request.url()).pathname;
        const sourceId = pathname.slice(SOURCE_DELETE_STATUS_ROUTE.prefix.length, -SOURCE_DELETE_STATUS_ROUTE.suffix.length);
        if (
          pathname.startsWith(SOURCE_DELETE_STATUS_ROUTE.prefix) &&
          pathname.endsWith(SOURCE_DELETE_STATUS_ROUTE.suffix) &&
          sourceId.length > 0 &&
          !sourceId.includes('/')
        ) {
          deleteStatusReads += 1;
        }
      });
      await sourceButton.click();
      await expect.poll(() => deleteStatusReads).toBe(1);

      const inspector = page.getByRole('dialog', { name: 'Sources' });
      await inspector.getByLabel('Display name', { exact: true }).fill('Organized evidence');
      await inspector.getByRole('combobox', { name: 'Folder', exact: true }).selectOption({ label: 'Research' });
      await inspector.getByRole('button', { name: 'Save organization', exact: true }).click();

      const updatedPath = join(dataDir, 'organized-source-update.md');
      writeFileSync(updatedPath, Array.from({ length: 105 }, (_, index) => `second revision evidence ${String(index).padStart(3, '0')}`).join('\n\n'));
      await inspector.getByLabel('Update this file Source', { exact: true }).setInputFiles(updatedPath);
      await expect(inspector.getByText('second revision evidence 000', { exact: true })).toBeVisible();
      await expect(inspector.locator('dd').first()).toHaveText('2');
      await inspector.getByRole('button', { name: 'Next evidence page', exact: true }).click();
      await expect(inspector.getByText('second revision evidence 100', { exact: true })).toBeVisible();

      const finalPath = join(dataDir, 'organized-source-final.md');
      writeFileSync(finalPath, 'final revision evidence');
      await inspector.getByLabel('Update this file Source', { exact: true }).setInputFiles(finalPath);
      await expect(inspector.locator('dd').first()).toHaveText('3');
      await expect(inspector.getByRole('button', { name: 'Previous evidence page', exact: true })).toBeDisabled();
      await inspector.getByRole('button', { name: 'Next evidence page', exact: true }).click();
      await expect(inspector.getByText('final revision evidence', { exact: true })).toBeVisible();

      await inspector.getByRole('button', { name: 'Close details', exact: true }).click();
      await page.getByLabel('New folder name', { exact: true }).fill('Archive');
      await page.getByRole('button', { name: 'New folder', exact: true }).click();
      await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toContainText('Archive');
      await page.getByRole('combobox', { name: 'Folder', exact: true }).selectOption({ label: 'Research' });
      await page.getByLabel('Name', { exact: true }).fill('Research renamed');
      await page.getByRole('combobox', { name: 'Parent folder', exact: true }).selectOption({ label: 'Archive' });
      await page.getByRole('button', { name: 'Save name and location', exact: true }).click();
      await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toContainText('Research renamed');
      await expect(page.getByRole('combobox', { name: 'Parent folder', exact: true }).locator('option:checked')).toHaveText('Archive');
      await page.getByRole('button', { name: 'Delete folder', exact: true }).click();
      await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).not.toContainText('Research renamed');
      await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toBeFocused();
      await expect(page.getByRole('combobox', { name: 'Folder', exact: true }).locator('option:checked')).toHaveText('Archive');
      await page.getByRole('button', { name: 'Delete folder', exact: true }).click();
      await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toHaveValue('');
      await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toBeFocused();

      await page.getByRole('combobox', { name: 'Folder', exact: true }).selectOption('');
      const statusReadsBeforeReopen = deleteStatusReads;
      await page.getByRole('button', { name: /organized-source\.md|Organized evidence/u }).click();
      const reopenedInspector = page.getByRole('dialog', { name: 'Sources' });
      await expect.poll(() => deleteStatusReads).toBe(statusReadsBeforeReopen + 1);
      await page.waitForTimeout(250);
      expect(deleteStatusReads).toBe(statusReadsBeforeReopen + 1);

      await reopenedInspector.getByRole('button', { name: 'Delete source', exact: true }).click();
      const deleteDialog = page.getByRole('dialog', { name: 'Confirm source deletion' });
      const cascadeMode = deleteDialog.getByLabel('Also retract exclusively based Cognitions', { exact: true });
      await cascadeMode.click();
      await expect(cascadeMode).toBeChecked();
      await expect(deleteDialog.getByText('No Cognition depends exclusively on this Source.', { exact: true })).toBeVisible();
      const statusReadsBeforeCommit = deleteStatusReads;
      await deleteDialog.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
      await expect(reopenedInspector.getByText('Cognitions exclusively based on this Source were retracted.', { exact: true })).toBeVisible();
      await expect(reopenedInspector.getByText('The source was deleted and every participant completed.', { exact: true })).toBeVisible();
      await expect.poll(() => deleteStatusReads > statusReadsBeforeCommit).toBe(true);
      const settledStatusReads = deleteStatusReads;
      await page.waitForTimeout(250);
      expect(deleteStatusReads).toBe(settledStatusReads);

      if (process.platform !== 'win32') await context.close();
    },
    process.platform === 'win32' ? [() => context.close()] : [],
  );
});

test('default source deletion preserves cognition and never paints a stale cached source', async ({ browser }: { browser: Browser }) => {
  const contract = new ModelContractServer();
  let context: BrowserContext | null = null;
  await runE2EWithCleanup('source deletion model contract', async () => {
    await contract.start();
    context = await browser.newContext({ locale: 'en-US' });
    const page = await context.newPage();
    await openReadyControlCenter(page);

    await activateSyntheticModel(page, contract);

    await navigateTo(page, '/data-privacy');
    const filePath = join(dataDir, 'live-delete-cache.md');
    writeFileSync(filePath, '# Live delete cache\n\nthis source must not reappear from IndexedDB.');
    await page.getByLabel('File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)', { exact: true }).setInputFiles(filePath);
    await page.getByTestId('file-import-mode-distill').check();
    await page.getByRole('button', { name: 'Import this file', exact: true }).click();
    await expect(page.getByTestId('file-import-distill-queued')).toBeVisible();

    await navigateTo(page, '/hive');
    const cognitionButton = page.getByRole('button', { name: /Synthetic E2E distill statement\./ });
    await expect
      .poll(
        async () => {
          await reloadAndWaitForRead(page, '/api/v1/cognition-hive/tiles');
          return cognitionButton.count();
        },
        { timeout: 30_000 },
      )
      .toBe(1);

    await navigateTo(page, '/sources');
    const sourceButton = page.getByRole('button', { name: /live-delete-cache\.md/ });
    await expect(sourceButton).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            new Promise<number>((resolve, reject) => {
              const request = indexedDB.open('sapilume-display-cache');
              request.onerror = () => reject(request.error);
              request.onsuccess = () => {
                const database = request.result;
                const count = database.transaction('records', 'readonly').objectStore('records').count();
                count.onerror = () => {
                  database.close();
                  reject(count.error);
                };
                count.onsuccess = () => {
                  database.close();
                  resolve(count.result);
                };
              };
            }),
        ),
      )
      .toBeGreaterThan(0);

    await page.route('**/api/v1/sources?**', (route) => route.abort());
    await page.reload();
    await expect(sourceButton).toBeVisible();
    await page.unroute('**/api/v1/sources?**');

    await sourceButton.click();
    const inspector = page.getByRole('dialog', { name: 'Sources' });
    await inspector.getByRole('button', { name: 'Delete source', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Confirm source deletion' });
    await expect(deleteDialog.locator('dd')).toHaveText(['DELETE_SOURCE_KEEP_COGNITION', 'KEEP_COGNITION', 'DEGRADED_OR_MISSING']);
    await expect(deleteDialog.getByText('Default deletion never retracts or rewrites Cognition.')).toBeVisible();
    await deleteDialog.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
    await expect(inspector.getByText('The source was deleted and every participant completed.', { exact: true })).toBeVisible();
    await inspector.getByRole('button', { name: 'Close details', exact: true }).click();

    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            new Promise<number>((resolve, reject) => {
              const request = indexedDB.open('sapilume-display-cache');
              request.onerror = () => reject(request.error);
              request.onsuccess = () => {
                const database = request.result;
                const records = database.transaction('records', 'readonly').objectStore('records').getAll();
                records.onerror = () => {
                  database.close();
                  reject(records.error);
                };
                records.onsuccess = () => {
                  database.close();
                  resolve(
                    records.result
                      .filter((record) => record.key?.space === 'sources')
                      .flatMap((record) => (Array.isArray(record.value?.rows) ? record.value.rows : []))
                      .filter((row) => row.displayName === 'live-delete-cache.md' && row.lifecycleState !== 'CONTENT_REMOVED').length,
                  );
                };
              };
            }),
        ),
      )
      .toBe(0);

    // The session refresh may already cache the content-free tombstone identity,
    // but no pre-delete Source record survives the physical purge.
    await page.reload();
    const tombstone = page.getByRole('button', { name: /live-delete-cache\.md/ });
    await expect(tombstone).toBeVisible();
    await expect(tombstone).toContainText('CONTENT_REMOVED');
    await expect(tombstone).not.toContainText('ACTIVE');

    await navigateTo(page, '/hive');
    await expect(cognitionButton).toBeVisible();
    await cognitionButton.click();
    const cognitionInspector = page.getByRole('dialog', { name: 'Cognition Hive' });
    await expect(cognitionInspector.getByText(/DEGRADED|MISSING/, { exact: true })).toBeVisible();
  }, [() => context?.close(), () => contract.stop()]);
});
