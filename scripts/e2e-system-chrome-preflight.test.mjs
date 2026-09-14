import assert from 'node:assert/strict';
import test from 'node:test';
import systemChromeGlobalSetup, { requireSystemChrome } from './e2e-system-chrome-preflight.mjs';

test('system Chrome preflight closes the verified browser', async () => {
  let closed = false;
  await requireSystemChrome({
    launch: async () => ({
      close: async () => {
        closed = true;
      },
    }),
  });
  assert.equal(closed, true);
});

test('system Chrome preflight fails explicitly when the chrome channel is absent', async () => {
  await assert.rejects(
    requireSystemChrome({
      launch: async () => {
        throw new Error('missing executable');
      },
    }),
    /SYSTEM_GOOGLE_CHROME_REQUIRED/,
  );
});

test('Playwright global setup owns its launcher instead of treating config as one', async () => {
  assert.equal(systemChromeGlobalSetup.length, 0);
});
