import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * P2-02A—P2-04B E2E: Settings exercises all three model roles through candidate → synthetic
 * smoke → activate over real loopback TLS. The empty-vector rebuild below
 * proves UI/composition and zero-content activation without real-content
 * egress; the non-empty real-adapter owner path is covered in the Core suite.
 * Temporary data dir and synthetic input only.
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
 * The local contract server: it only ever receives the built-in synthetic
 * smoke request and answers with a valid batch echoing the request window,
 * or a definite failure in error mode.
 */
class ModelContractServer {
  mode: 'valid' | 'error' = 'valid';
  requestCount = 0;
  private server: Server | null = null;
  baseUrl = '';

  async start(): Promise<void> {
    this.server = createHttpServer(E2E_TLS_IDENTITY, (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        this.requestCount += 1;
        response.on('error', () => undefined);
        if (this.mode === 'error') {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'contract failure' } }));
          return;
        }
        if (request.url?.endsWith('/v1/embeddings')) {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            model: string;
            input: string[];
          };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            object: 'list',
            model: body.model,
            data: body.input.map((_text, index) => ({
              object: 'embedding',
              index,
              embedding: [1, 0],
            })),
          }));
          return;
        }
        if (request.url?.endsWith('/v1/rerank')) {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            model: string;
            candidates: Array<{ alias: string }>;
          };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            model: body.model,
            results: body.candidates.map(({ alias }, index) => ({
              alias,
              relevance_score: body.candidates.length - index,
            })),
          }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const payload = JSON.parse(
          body.messages.find((message) => message.role === 'user')?.content ?? '{}',
        ) as { spans: Array<{ spanId: string; sourceRevisionId: string }> };
        const firstSpan = payload.spans[0];
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-e2e-contract',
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
                        statement: 'Synthetic E2E smoke statement.',
                        type: 'OperationalLearning',
                        targetSpanIds: [firstSpan?.spanId ?? 'missing'],
                        sourceRevisionIds: [firstSpan?.sourceRevisionId ?? 'missing'],
                        applicability: {
                          summary: 'synthetic model smoke',
                          activities: ['model verification'],
                          objects: ['synthetic evidence'],
                          toolsTechnologies: [],
                          environments: [],
                          audiences: [],
                        },
                        allowedInfluence: ['RETRIEVAL'],
                        temporalValidity: { kind: 'STANDING' },
                        assertionStatus: 'AUTO_DERIVED',
                        confidence: 0.9,
                        rationaleSummary: 'Directly supported by the synthetic span.',
                        relations: [],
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
    this.baseUrl = `https://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolveClose) => this.server?.close(() => resolveClose()));
    this.server = null;
  }
}

test.beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-f104-e2e-'));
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

async function saveCandidate(
  card: Locator,
  endpointUrl: string,
  limits: { input: string; output: string; timeout: string } = {
    input: '4096',
    output: '1024',
    timeout: '30000',
  },
): Promise<void> {
  await card.getByRole('textbox', { name: 'Endpoint URL', exact: true }).fill(endpointUrl);
  await card.getByRole('textbox', { name: 'Model ID', exact: true }).fill('qwen3-synthetic');
  await card
    .getByRole('spinbutton', { name: 'Input budget (tokens)', exact: true })
    .fill(limits.input);
  await card
    .getByRole('spinbutton', { name: 'Output budget (tokens)', exact: true })
    .fill(limits.output);
  await card
    .getByRole('spinbutton', { name: 'Timeout per call (ms)', exact: true })
    .fill(limits.timeout);
  await card
    .getByRole('combobox', { name: 'Credential action', exact: true })
    .selectOption('clear');
  await card.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await expect(card.getByText('Candidate saved.', { exact: true })).toBeVisible();
}

test('the model card walks candidate → synthetic smoke → activate and keeps it across reload', async ({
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
  const card = page.getByTestId('model-profile-llm');

  const endpointUrl = `${contract.baseUrl}/v1/chat/completions`;
  await saveCandidate(card, endpointUrl, { input: '8192', output: '1536', timeout: '45000' });
  await expect(card.getByTestId('model-profile-state')).toContainText('Candidate (unverified)');

  await card.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(
    card.getByText('Synthetic smoke passed; ready to activate.', { exact: true }),
  ).toBeVisible();
  await expect(card.getByTestId('model-profile-state')).toContainText('Verified');
  expect(contract.requestCount).toBe(1);

  await card.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(card.getByText('Profile activated.', { exact: true })).toBeVisible();
  await expect(card.getByTestId('model-profile-state')).toContainText('Active');

  await page.reload();
  const reloadedCard = page.getByTestId('model-profile-llm');
  await expect(reloadedCard.getByTestId('model-profile-state')).toContainText('Active');
  await expect(
    reloadedCard.getByRole('textbox', { name: 'Endpoint URL', exact: true }),
  ).toHaveValue(endpointUrl);
  await expect(reloadedCard.getByRole('textbox', { name: 'Model ID', exact: true })).toHaveValue(
    'qwen3-synthetic',
  );
  await expect(
    reloadedCard.getByRole('spinbutton', { name: 'Input budget (tokens)', exact: true }),
  ).toHaveValue('8192');
  await expect(
    reloadedCard.getByRole('spinbutton', { name: 'Output budget (tokens)', exact: true }),
  ).toHaveValue('1536');
  await expect(
    reloadedCard.getByRole('spinbutton', { name: 'Timeout per call (ms)', exact: true }),
  ).toHaveValue('45000');

  await reloadedCard
    .getByRole('spinbutton', { name: 'Timeout per call (ms)', exact: true })
    .fill('46000');
  await reloadedCard.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await expect(reloadedCard.getByText('Candidate saved.', { exact: true })).toBeVisible();
  await expect(
    reloadedCard.getByRole('textbox', { name: 'Endpoint URL', exact: true }),
  ).toHaveValue(endpointUrl);
  await expect(reloadedCard.getByRole('textbox', { name: 'Model ID', exact: true })).toHaveValue(
    'qwen3-synthetic',
  );
  await expect(
    reloadedCard.getByRole('spinbutton', { name: 'Input budget (tokens)', exact: true }),
  ).toHaveValue('8192');
  await expect(
    reloadedCard.getByRole('spinbutton', { name: 'Output budget (tokens)', exact: true }),
  ).toHaveValue('1536');
  await expect(
    reloadedCard.getByRole('spinbutton', { name: 'Timeout per call (ms)', exact: true }),
  ).toHaveValue('46000');
  await context.close();
  await contract.stop();
});

test('the Embedding card verifies, grants, and activates a zero-content vector generation', async ({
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
  const card = page.getByTestId('model-profile-embedding');
  const endpointUrl = `${contract.baseUrl}/v1/embeddings`;

  await card.getByRole('textbox', { name: 'Endpoint URL', exact: true }).fill(endpointUrl);
  await card.getByRole('textbox', { name: 'Model ID', exact: true }).fill('embed-synthetic');
  await card.getByRole('spinbutton', { name: 'Vector dimension', exact: true }).fill('2');
  await card.getByRole('spinbutton', { name: 'Timeout per call (ms)', exact: true }).fill('30000');
  await card.getByRole('combobox', { name: 'Credential action', exact: true }).selectOption('clear');
  await card.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await expect(card.getByTestId('model-profile-state')).toContainText('Candidate (unverified)');

  await card.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(card.getByTestId('model-profile-state')).toContainText('Verified');
  expect(contract.requestCount).toBe(1);
  await card.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(card.getByTestId('model-profile-state')).toContainText('Active');
  await card.getByRole('button', { name: 'Grant index processing', exact: true }).click();
  await card.getByRole('button', { name: 'Grant query processing', exact: true }).click();
  await expect(card.getByTestId('model-remote-granted')).toBeVisible();
  await card.getByRole('button', { name: 'Rebuild vectors', exact: true }).click();
  await expect(card.getByText('Vector rebuild completed.', { exact: true })).toBeVisible();
  await expect(card.getByTestId('vector-index-status')).toContainText('CURRENT');

  await page.reload();
  const reloadedCard = page.getByTestId('model-profile-embedding');
  await expect(reloadedCard.getByTestId('model-profile-state')).toContainText('Active');
  await expect(reloadedCard.getByRole('textbox', { name: 'Endpoint URL', exact: true }))
    .toHaveValue(endpointUrl);
  await expect(reloadedCard.getByRole('spinbutton', { name: 'Vector dimension', exact: true }))
    .toHaveValue('2');
  await expect(reloadedCard.getByTestId('vector-index-status')).toContainText('CURRENT');
  await context.close();
  await contract.stop();
});

test('the Reranker card verifies, activates and grants only remote reranking', async ({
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
  const card = page.getByTestId('model-profile-reranker');
  const endpointUrl = `${contract.baseUrl}/v1/rerank`;

  await card.getByRole('textbox', { name: 'Endpoint URL', exact: true }).fill(endpointUrl);
  await card.getByRole('textbox', { name: 'Model ID', exact: true }).fill('rerank-synthetic');
  await card.getByRole('spinbutton', { name: 'Candidate limit', exact: true }).fill('32');
  await card.getByRole('spinbutton', { name: 'Timeout per call (ms)', exact: true }).fill('30000');
  await card.getByRole('combobox', { name: 'Credential action', exact: true }).selectOption('clear');
  await card.getByRole('button', { name: 'Save candidate', exact: true }).click();
  await expect(card.getByTestId('model-profile-state')).toContainText('Candidate (unverified)');

  await card.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(card.getByTestId('model-profile-state')).toContainText('Verified');
  expect(contract.requestCount).toBe(1);
  await card.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(card.getByTestId('reranker-grant-required')).toBeVisible();
  await card.getByRole('button', { name: 'Grant remote reranking', exact: true }).click();
  await expect(card.getByTestId('model-remote-granted')).toBeVisible();

  await page.reload();
  const reloaded = page.getByTestId('model-profile-reranker');
  await expect(reloaded.getByTestId('model-profile-state')).toContainText('Active');
  await expect(reloaded.getByRole('textbox', { name: 'Endpoint URL', exact: true }))
    .toHaveValue(endpointUrl);
  await expect(reloaded.getByRole('spinbutton', { name: 'Candidate limit', exact: true }))
    .toHaveValue('32');
  await expect(reloaded.getByTestId('model-remote-granted')).toBeVisible();
  await context.close();
  await contract.stop();
});

test('a failing smoke renders its code in place and never activates', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const contract = new ModelContractServer();
  contract.mode = 'error';
  await contract.start();
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/settings');
  const card = page.getByTestId('model-profile-llm');

  await saveCandidate(card, `${contract.baseUrl}/v1/chat/completions`);
  await card.getByRole('button', { name: 'Test with synthetic input', exact: true }).click();
  await expect(card.getByTestId('model-profile-error')).toBeVisible();
  await expect(card.getByTestId('model-profile-error')).toContainText('MODEL_HTTP_TRANSIENT');
  await expect(card.getByTestId('model-profile-state')).toContainText('Candidate (unverified)');
  await expect(card.getByRole('button', { name: 'Activate', exact: true })).toBeDisabled();
  expect(contract.requestCount).toBe(3);
  await context.close();
  await contract.stop();
});

test('a remote candidate explains its exact grant requirement before any real processing', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await openReadyControlCenter(page);
  await navigateTo(page, '/settings');
  const card = page.getByTestId('model-profile-llm');

  await saveCandidate(card, 'https://models.example.com/v1/chat/completions');
  await expect(card.getByTestId('model-profile-state')).toContainText('models.example.com:443');
  await expect(card.getByTestId('model-remote-grant-notice')).toBeVisible();
  await context.close();
});

test('a non-HTTPS endpoint is refused before any wire call', async ({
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
  const card = page.getByTestId('model-profile-llm');

  await card
    .getByRole('textbox', { name: 'Endpoint URL', exact: true })
    .fill(`${contract.baseUrl.replace('https://', 'http://')}/v1/chat/completions`);
  await card.getByRole('textbox', { name: 'Model ID', exact: true }).fill('qwen3-synthetic');
  await card
    .getByRole('combobox', { name: 'Credential action', exact: true })
    .selectOption('clear');
  await card.getByRole('button', { name: 'Save candidate', exact: true }).click();

  await expect(card.getByTestId('model-profile-error')).toContainText(
    'MODEL_PROFILE_ENDPOINT_INVALID',
  );
  await expect(card.getByText('Candidate saved.', { exact: true })).toHaveCount(0);
  expect(contract.requestCount).toBe(0);
  await context.close();
  await contract.stop();
});
