import { openControlCenter } from '../dist/composition/control-center-launcher.js';
import { startCore } from '../dist/composition/root.js';
import { FakePlatformAdapter } from '../dist/platform/platform-adapter.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const dataDir = process.env.SAPILUME_PERFORMANCE_DATA_DIR;
const port = Number(process.env.SAPILUME_PERFORMANCE_PORT);
if (!dataDir || !Number.isInteger(port) || port < 1) {
  throw new Error('source performance child requires an exact data directory and port');
}

const platform = new FakePlatformAdapter(dataDir);
const emptyProbes = {
  codexProbe: {
    probeCodex: () => Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
  },
  codexPluginProbe: {
    probeCodexPlugin: () => Promise.resolve({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    }),
  },
};

const eventLoopLag = monitorEventLoopDelay({ resolution: 10 });
eventLoopLag.enable();
await new Promise((resolve) => setImmediate(resolve));
const core = await startCore({ dataDir, port, platform, autoOpen: false, ...emptyProbes });
const opened = await openControlCenter({ dataDir }, platform);
process.send?.({
  kind: 'ready',
  canonicalUrl: opened.canonicalUrl,
  openUrl: opened.openUrl,
});

let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  await core.close();
  process.exit(0);
};
process.on('message', (message) => {
  if (typeof message === 'object' && message !== null && message.kind === 'start-lag') {
    eventLoopLag.disable();
    eventLoopLag.reset();
    eventLoopLag.enable();
    process.send?.({ kind: 'lag-started', requestId: message.requestId });
    return;
  }
  if (typeof message === 'object' && message !== null && message.kind === 'read-lag') {
    eventLoopLag.disable();
    process.send?.({
      kind: 'lag-result',
      requestId: message.requestId,
      p99Ms: eventLoopLag.percentile(99) / 1_000_000,
    });
    return;
  }
  if (message === 'close') void close();
});
process.on('SIGINT', () => void close());
process.on('SIGTERM', () => void close());
