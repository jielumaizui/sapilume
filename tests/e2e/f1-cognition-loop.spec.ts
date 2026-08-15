import { expect, test, type Browser, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeFetchViaPage } from './browser-fetch';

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
let codexHome: string;
let credentialBroker: ChildProcess | null = null;
let coreProcess: ChildProcess | null = null;

const credentialBrokerScript = fileURLToPath(
  new URL('./credential-broker.mjs', import.meta.url),
);
const commandWorkerScript = fileURLToPath(new URL('./command-worker.mjs', import.meta.url));

// P2-02A: model contract servers run over real loopback TLS with the
// checked-in test-only certificate; the Core trusts it through the injected
// e2e model transport (see command-worker.mjs).
const E2E_TLS_IDENTITY = {
  cert: readFileSync(
    new URL('../../apps/core/test-fixtures/loopback-https/cert.pem', import.meta.url),
    'utf8',
  ),
  key: readFileSync(
    new URL('../../apps/core/test-fixtures/loopback-https/key.pem', import.meta.url),
    'utf8',
  ),
};
const connectorBridgeWorkerScript = fileURLToPath(
  new URL('./connector-bridge-worker.mjs', import.meta.url),
);
const isolatedCodexInstallationId = 'sapilume-e2e-codex-installation';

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
      env: {
        ...process.env,
        SAPILUME_NO_AUTO_OPEN: '1',
        SAPILUME_E2E_CODEX_INSTALLATION_ID: isolatedCodexInstallationId,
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

async function runHook(payload: Record<string, unknown>, bridgeRequestId: string): Promise<Record<string, unknown>> {
  const child = spawn(
    process.execPath,
    [
      connectorBridgeWorkerScript,
      'hook',
      dataDir,
      credentialSocketPath,
      codexHome,
      bridgeRequestId,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  child.stdin?.end(`${JSON.stringify(payload)}\n`);
  const code = await new Promise<number | null>((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('exit', resolveExit);
  });
  expect(code, stderr).toBe(0);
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
    cwd: join(dataDir, 'isolated-work'),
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
    this.server = createHttpServer(E2E_TLS_IDENTITY, (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const payload = JSON.parse(
          body.messages.find((message) => message.role === 'user')?.content ?? '{}',
        ) as {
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
                        relation: null,
                      },
                    ],
                    ...(payload.triggerKind === 'AUTOMATIC_WINDOW'
                      ? {
                          windowContentResult: { kind: 'PROPOSED' },
                          windowBoundaryReview:
                            payload.windowBoundaryConstraint === undefined
                              ? null
                              : {
                                  decision: payload.windowBoundaryConstraint === 'MAY_CLOSE'
                                    ? 'CLOSE'
                                    : 'KEEP_OPEN',
                                  reasonCode: payload.windowBoundaryConstraint === 'MAY_CLOSE'
                                    ? 'NATIVE_TURN_COMPLETE'
                                    : 'PARTIAL_NATIVE_TURN',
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
    await new Promise<void>((resolveListen) => this.server?.listen(0, '127.0.0.1', resolveListen));
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `https://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolveClose) => this.server?.close(() => resolveClose()));
    this.server = null;
  }
}

async function activateSyntheticModel(
  page: Page,
  contract: ModelContractServer,
  grantProcessing = true,
): Promise<void> {
  await navigateTo(page, '/settings');
  const card = page.getByTestId('model-profile-llm');
  await card.getByRole('textbox', { name: 'Endpoint URL', exact: true })
    .fill(`${contract.baseUrl}/v1/chat/completions`);
  await card.getByRole('textbox', { name: 'Model ID', exact: true }).fill('qwen3-synthetic');
  await card.getByRole('combobox', { name: 'Credential action', exact: true }).selectOption('clear');
  await card.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await expect(card.getByText('Candidate saved.', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(card.getByText('Synthetic smoke passed; ready to activate.', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(card.getByText('Profile activated.', { exact: true })).toBeVisible();
  if (grantProcessing) {
    await card.getByTestId('model-remote-grant-required').getByRole('button').click();
    await expect(card.getByTestId('model-remote-granted')).toBeVisible();
  }
}

test.beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-f106-e2e-'));
  codexHome = join(dataDir, 'codex-home');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(join(dataDir, 'isolated-work'), { recursive: true });
  writeFileSync(join(codexHome, 'installation_id'), `${isolatedCodexInstallationId}\n`);
  credentialSocketPath = join(dataDir, 'credential.sock');
  credentialBroker = spawn(process.execPath, [credentialBrokerScript, credentialSocketPath], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await waitForProcessMessage(credentialBroker, 'credential-broker-ready');
  await startCoreInstance(await freePort());
});

test('two stateless v13 bridge processes compose through Core, SQLite and Context across restart', async ({
  browser,
}: {
  browser: Browser;
}) => {
  test.setTimeout(90_000);
  const contract = new ModelContractServer();
  await contract.start();
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);

  await navigateTo(page, '/data-privacy');
  const captureCard = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'New conversation capture', exact: true }) });
  const contextCard = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Context delivery', exact: true }) });
  await captureCard.getByRole('button', { name: 'Turn on', exact: true }).click();
  await contextCard.getByRole('button', { name: / · Turn on$/ }).click();
  await expect(captureCard.getByText('On', { exact: true })).toBeVisible();
  await expect(contextCard.getByText('On', { exact: true })).toBeVisible();
  await activateSyntheticModel(page, contract);

  const evidenceText = 'Bridge composition evidence alpha-7391 remains globally addressable.';
  const firstPayload = promptPayload('bridge-turn-1', evidenceText);
  expect(await runHook(firstPayload, 'hook-bridge-request-1')).toEqual({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: '',
    },
  });

  await navigateTo(page, '/sources');
  await page.getByRole('combobox').first().selectOption('AGENT_CONVERSATION');
  const conversationSource = page.getByRole('button', { name: /AGENT_CONVERSATION/ });
  await expect.poll(async () => {
    await page.reload();
    await expect(page.getByText('Opening page…', { exact: true })).toHaveCount(0);
    return conversationSource.count();
  }, { timeout: 30_000 }).toBe(1);

  const mcpTransport = new StdioClientTransport({
    command: process.execPath,
    args: [
      connectorBridgeWorkerScript,
      'mcp',
      dataDir,
      credentialSocketPath,
      codexHome,
    ],
    cwd: join(dataDir, 'isolated-work'),
    stderr: 'pipe',
  });
  const mcp = new Client({ name: 'sapilume-e2e-client', version: '1.0.0' });
  await mcp.connect(mcpTransport);
  try {
    const status = await mcp.callTool({ name: 'connector_status', arguments: {} });
    expect(status.structuredContent).toMatchObject({ contractVersion: 13, binding: 'active' });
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
      await expect.poll(async () => {
        const polled = await mcp.callTool({
          name: 'cognition_command_status',
          arguments: { operationId: receipt.operationId },
        });
        finalReceipt = polled.structuredContent as typeof finalReceipt;
        return finalReceipt.outcome;
      }, { timeout: 30_000 }).toBe('FINAL');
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
    await mcp.close();
  }

  let deliveredContext = '';
  let contextTurn = 0;
  await expect.poll(async () => {
    contextTurn += 1;
    const response = await runHook(
      promptPayload(
        `bridge-context-turn-${contextTurn}`,
        'Use Synthetic E2E distill statement for this task.',
      ),
      `hook-context-request-${contextTurn}`,
    );
    deliveredContext = ((response.hookSpecificOutput as { additionalContext?: string } | undefined)
      ?.additionalContext ?? '');
    return deliveredContext;
  }, { timeout: 30_000 }).toContain('Synthetic E2E distill statement.');

  await navigateTo(page, '/data-privacy');
  await page.getByRole('button', { name: 'Request stop', exact: true }).first().click();
  await expect(page.getByText(
    'The Codex Connector observes run boundaries but cannot interrupt active Codex work. Stop it directly in Codex.',
    { exact: true },
  ).first()).toBeVisible();

  await navigateTo(page, '/sources');
  await page.reload();
  await conversationSource.click();
  const sourceInspector = page.getByRole('dialog', { name: 'Sources' });
  const revisionBeforeReplay = await sourceInspector.locator('dd').first().textContent();
  await sourceInspector.getByRole('button', { name: 'Close details', exact: true }).click();

  await stopCoreInstance();
  await startCoreInstance();
  expect(await runHook(firstPayload, 'hook-bridge-request-after-restart')).toMatchObject({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit' },
  });
  await page.reload();
  await conversationSource.click();
  await expect(sourceInspector.locator('dd').first()).toHaveText(revisionBeforeReplay ?? '');
  await sourceInspector.getByRole('button', { name: 'Close details', exact: true }).click();

  await navigateTo(page, '/data-privacy');
  await expect(page.getByText(
    'The Codex Connector observes run boundaries but cannot interrupt active Codex work. Stop it directly in Codex.',
    { exact: true },
  )).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Request stop', exact: true })).toHaveCount(1);

  await context.close();
  await contract.stop();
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

  // The remote model and processing grant are committed through their real owners.
  await activateSyntheticModel(page, contract);

  // Import a real multi-paragraph markdown into the one global cognition space.
  await navigateTo(page, '/data-privacy');
  const text = Array.from(
    { length: 6 },
    (_, index) => `# section ${index}\n\nsynthetic paragraph ${index} 世界`,
  ).join('\n\n');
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

test('an active verified model without the exact remote grant blocks before body egress', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const contract = new ModelContractServer();
  await contract.start();
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await activateSyntheticModel(page, contract, false);
  expect(contract.recordedSpanCounts).toEqual([2]);

  await navigateTo(page, '/data-privacy');
  const filePath = join(dataDir, 'permission-gated-distill.md');
  writeFileSync(filePath, '# gated\n\nNo real model body may leave without the exact grant.');
  await page.getByLabel(
    'File (.txt / .md / .pdf / .docx / .xlsx / .pptx / .html)',
    { exact: true },
  ).setInputFiles(filePath);
  await page.getByTestId('file-import-mode-distill').check();
  await page.getByRole('button', { name: 'Import this file', exact: true }).click();
  await expect(page.getByTestId('file-import-distill-queued')).toBeVisible();

  await navigateTo(page, '/workshop');
  await expect.poll(async () => {
    await page.reload();
    await expect(page.getByText('Opening page…', { exact: true })).toHaveCount(0);
    return page.getByText('Permission required', { exact: true }).count();
  }, { timeout: 30_000 }).toBeGreaterThan(0);
  expect(contract.recordedSpanCounts).toEqual([2]);
  await context.close();
  await contract.stop();
});

test('direct cognition actions keep Source evidence, avoid a model call and show the withdrawn result honestly', async ({
  browser,
}: {
  browser: Browser;
}) => {
  test.setTimeout(120_000);
  const contract = new ModelContractServer();
  await contract.start();
  const context = await browser.newContext({ locale: 'en-US' });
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
  const globalSearch = page.getByRole('search').getByRole('searchbox', { name: 'Global search' });
  await globalSearch.fill('direct');
  await expect(page.getByRole('region', { name: 'Sources', exact: true })).toContainText('direct-actions.md');
  await globalSearch.fill('Synthetic E2E');
  await expect(page.getByRole('region', { name: 'Formation', exact: true })).toBeVisible();
  const cognitionResults = page.getByRole('region', { name: 'Cognition', exact: true });
  await expect(cognitionResults).toContainText('Synthetic E2E distill statement.');
  await cognitionResults.getByRole('option').first().click();
  await expect(page).toHaveURL(/\/hive\?[^#]*inspect=cognition/u);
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

  await inspector.getByRole('button', { name: 'Correct', exact: true }).click();
  const correctionDialog = page.getByRole('dialog', { name: 'Correct cognition' });
  await correctionDialog.getByRole('textbox', { name: 'Corrected statement', exact: true }).fill(
    'Corrected direct-action cognition.',
  );
  let processingReceipt: Record<string, unknown> | null = null;
  await page.route(
    (url) => url.pathname === '/api/v1/cognition-commands',
    async (route) => {
      // Replay through the page: Node-side route.fetch cannot resolve the
      // canonical *.localhost host on macOS (see browser-fetch.ts).
      const fetched = await routeFetchViaPage(page, route);
      const body = fetched.body as Record<string, unknown>;
      processingReceipt = { ...body, outcome: 'PROCESSING', finalResult: null };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(processingReceipt),
      });
    },
    { times: 1 },
  );
  let failObservation!: () => void;
  const observationFailed = new Promise<void>((resolve) => { failObservation = resolve; });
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
  await correctionDialog.getByRole('button', { name: 'Confirm action', exact: true }).click();
  await observationFailed;
  expect(await page.evaluate(() => localStorage.getItem('sapilume.cognition-command-resume.v1')))
    .toContain('CORRECT');
  await page.reload();
  await expect.poll(() => receiptReads, { timeout: 80_000 }).toBeGreaterThan(22);
  await expect.poll(
    () => page.evaluate(() => localStorage.getItem('sapilume.cognition-command-resume.v1')),
    { timeout: 10_000 },
  ).toBeNull();
  await expect(correctionDialog).toHaveCount(0);
  await expect(inspector.getByRole('paragraph').filter({ hasText: 'Corrected direct-action cognition.' }))
    .toHaveText('Corrected direct-action cognition.');

  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await navigateTo(page, '/');
  await expect(page.getByRole('button', { name: 'Allowed sources: 1. 1 allowed sources' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Candidate cognition: 0. 0 forming proposals' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Active cognition: 1. Traceable & reversible' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'AllowedInfluence: 0. Approved scope only' })).toBeVisible();

  await navigateTo(page, '/hive');
  await page.getByRole('button', { name: /Corrected direct-action cognition\./ }).click();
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
  await page.getByRole('button', { name: /direct-actions\.md/ }).click();
  const sourceInspector = page.getByRole('dialog', { name: 'Sources' });
  await expect(sourceInspector.getByText(/source evidence stays after Forget\./)).toBeVisible();

  // The generation-bound default deletion contract is independent of the
  // Cognition lifecycle: it never invents another withdrawal.
  await sourceInspector.getByRole('button', { name: 'Delete source', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: 'Confirm source deletion' });
  await expect(deleteDialog.locator('dd')).toHaveText([
    'DELETE_SOURCE_KEEP_COGNITION',
    'KEEP_COGNITION',
    'DEGRADED_OR_MISSING',
  ]);
  await deleteDialog.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
  await expect(
    sourceInspector.getByText('The source was deleted and every participant completed.', { exact: true }),
  ).toBeVisible();

  await context.close();
  await contract.stop();
});

test('Source folders, organization, file update and empty explicit cascade survive the real browser path', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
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
  await expect.poll(async () => {
    await page.reload();
    await expect(page.getByText('Opening page…', { exact: true })).toHaveCount(0);
    return sourceButton.count();
  }, { timeout: 30_000 }).toBe(1);

  await page.getByLabel('New folder name', { exact: true }).fill('Research');
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toContainText('Research');
  await sourceButton.click();

  const inspector = page.getByRole('dialog', { name: 'Sources' });
  await inspector.getByLabel('Display name', { exact: true }).fill('Organized evidence');
  await inspector.getByRole('combobox', { name: 'Folder', exact: true }).selectOption({ label: 'Research' });
  await inspector.getByRole('button', { name: 'Save organization', exact: true }).click();

  const updatedPath = join(dataDir, 'organized-source-update.md');
  writeFileSync(updatedPath, Array.from(
    { length: 105 },
    (_, index) => `second revision evidence ${String(index).padStart(3, '0')}`,
  ).join('\n\n'));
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
  await page.getByRole('combobox', { name: 'Folder', exact: true }).selectOption({ label: 'Research' });
  await page.getByLabel('Name', { exact: true }).fill('Research renamed');
  await page.getByRole('button', { name: 'Save name and location', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toContainText('Research renamed');
  await page.getByRole('button', { name: 'Delete folder', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).not.toContainText('Research renamed');

  await page.getByRole('combobox', { name: 'Folder', exact: true }).selectOption('');
  await page.getByRole('button', { name: /organized-source\.md|Organized evidence/u }).click();
  const reopenedInspector = page.getByRole('dialog', { name: 'Sources' });

  await reopenedInspector.getByRole('button', { name: 'Delete source', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: 'Confirm source deletion' });
  const cascadeMode = deleteDialog.getByLabel(
    'Also retract exclusively based Cognitions',
    { exact: true },
  );
  await cascadeMode.click();
  await expect(cascadeMode).toBeChecked();
  await expect(deleteDialog.getByText('No Cognition depends exclusively on this Source.', { exact: true }))
    .toBeVisible();
  let postCommitStatusReads = 0;
  await page.route('**/api/v1/sources/*/deletion-status', async (route) => {
    postCommitStatusReads += 1;
    await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
  });
  await deleteDialog.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
  await expect(reopenedInspector.getByText(
    'Cognitions exclusively based on this Source were retracted.',
    { exact: true },
  )).toBeVisible();
  expect(postCommitStatusReads).toBe(0);

  await context.close();
});

test('default source deletion preserves cognition and never paints a stale cached source', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const contract = new ModelContractServer();
  await contract.start();
  const context = await browser.newContext({ locale: 'en-US' });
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
        await page.reload();
        await expect(page.getByText('Opening page…', { exact: true })).toHaveCount(0);
        return cognitionButton.count();
      },
      { timeout: 30_000 },
    )
    .toBe(1);

  await navigateTo(page, '/sources');
  const sourceButton = page.getByRole('button', { name: /live-delete-cache\.md/ });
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

  await page.route('**/api/v1/sources?**', (route) => route.abort());
  await page.reload();
  await expect(sourceButton).toBeVisible();
  await page.unroute('**/api/v1/sources?**');

  await sourceButton.click();
  const inspector = page.getByRole('dialog', { name: 'Sources' });
  await inspector.getByRole('button', { name: 'Delete source', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: 'Confirm source deletion' });
  await expect(deleteDialog.locator('dd')).toHaveText([
    'DELETE_SOURCE_KEEP_COGNITION',
    'KEEP_COGNITION',
    'DEGRADED_OR_MISSING',
  ]);
  await expect(deleteDialog.getByText('Default deletion never retracts or rewrites Cognition.')).toBeVisible();
  await deleteDialog.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
  await expect(
    inspector.getByText('The source was deleted and every participant completed.', { exact: true }),
  ).toBeVisible();
  await inspector.getByRole('button', { name: 'Close details', exact: true }).click();

  await expect.poll(() => page.evaluate(async () => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('sapilume-display-cache');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const records = database.transaction('records', 'readonly').objectStore('records').getAll();
      records.onerror = () => reject(records.error);
      records.onsuccess = () => {
        database.close();
        resolve(records.result.filter((record) => record.key?.space === 'sources')
          .flatMap((record) => Array.isArray(record.value?.rows) ? record.value.rows : [])
          .filter((row) => row.displayName === 'live-delete-cache.md'
            && row.lifecycleState !== 'CONTENT_REMOVED').length);
      };
    };
  }))).toBe(0);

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
  await context.close();
  await contract.stop();
});
