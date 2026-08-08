import { createConnection } from 'node:net';
import {
  executeOpenCommand,
  toStartCoreOptions,
} from '../../apps/core/dist/main.js';
import { startCore } from '../../apps/core/dist/composition/root.js';

// Installation detection is the production read-only probe. The plugin probe
// stays deterministic because E2E must never install into the user's profile.
const E2E_PLUGIN_PROBE = {
  probeCodexPlugin: () =>
    Promise.resolve({
      marketplaceRegistered: false,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      error: null,
  }),
};

// Performance fixtures exercise the Control Center data surfaces, not Agent
// installation detection. Keeping this probe explicit prevents that isolated
// path from reading the user's CODEX_HOME; real Agent E2E continues to use the
// production read-only probe by default.
const E2E_NO_CODEX_PROBE = {
  probeCodex: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
};

const mode = process.argv[2];
const dataDir = process.argv[3];
const credentialSocketPath = process.argv[4];

if (mode === undefined || dataDir === undefined || credentialSocketPath === undefined) {
  throw new Error('command worker requires mode, data-dir and credential socket');
}

class BrokerSecureCredentialStore {
  request(payload) {
    return new Promise((resolveRequest, rejectRequest) => {
      const connection = createConnection(credentialSocketPath);
      connection.setEncoding('utf8');
      let buffer = '';
      connection.once('connect', () => connection.write(`${JSON.stringify(payload)}\n`));
      connection.on('data', (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline < 0) {
          return;
        }
        const response = JSON.parse(buffer.slice(0, newline));
        connection.end();
        if (response.ok) {
          resolveRequest(response.result);
        } else {
          const error = new Error(response.error?.message ?? 'credential broker failed');
          error.code = response.error?.code;
          rejectRequest(error);
        }
      });
      connection.once('error', rejectRequest);
    });
  }

  async read(service, account) {
    const result = await this.request({ operation: 'read', service, account });
    return result.value;
  }

  async create(service, account, secret) {
    await this.request({ operation: 'create', service, account, secret });
  }

  async delete(service, account) {
    await this.request({ operation: 'delete', service, account });
  }
}

class E2EPlatformAdapter {
  kind = 'e2e-process';
  credentials = new BrokerSecureCredentialStore();

  defaultDataDir() {
    return dataDir;
  }

  openBrowser(url) {
    return new Promise((resolveOpen, rejectOpen) => {
      if (process.send === undefined) {
        rejectOpen(new Error('command worker IPC is unavailable'));
        return;
      }
      process.send({ type: 'browser-open', url }, (error) => {
        if (error) {
          rejectOpen(error);
        } else {
          resolveOpen();
        }
      });
    });
  }
}

function send(message) {
  process.send?.(message);
}

async function runCore(platform) {
  const rawPort = process.argv[5];
  const flags = {
    dataDir,
    ...(rawPort === undefined ? {} : { port: Number(rawPort) }),
    noOpen: false,
  };
  const core = await startCore({
    ...toStartCoreOptions(flags),
    platform,
    ...(process.env.SAPILUME_E2E_NO_CODEX_PROBE === '1'
      ? { codexProbe: E2E_NO_CODEX_PROBE }
      : {}),
    codexPluginProbe: E2E_PLUGIN_PROBE,
  });
  send({ type: 'core-ready', canonicalUrl: core.url });
  process.on('message', (message) => {
    if (message?.type === 'stop') {
      void core.close().then(() => {
        send({ type: 'core-stopped' });
        setImmediate(() => process.exit(0));
      });
    }
  });
}

async function runLauncher(platform) {
  const opened = await executeOpenCommand({ dataDir, noOpen: false }, platform);
  send({ type: 'launcher-done', canonicalUrl: opened.canonicalUrl });
  setImmediate(() => process.exit(0));
}

const platform = new E2EPlatformAdapter();
const operation = mode === 'core' ? runCore(platform) : mode === 'open' ? runLauncher(platform) : null;

if (operation === null) {
  throw new Error(`unknown command worker mode: ${mode}`);
}

operation.catch((error) => {
  send({
    type: 'fatal',
    error: {
      code: error?.code,
      message: error instanceof Error ? error.message : String(error),
    },
  });
  setImmediate(() => process.exit(1));
});
