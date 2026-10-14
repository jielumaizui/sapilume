import { describe, expect, it } from 'vitest';
import { isSupportedNodeVersion } from './node-runtime-policy.js';
import { StableLauncherControlV1Schema } from './installation-lifecycle-schema-foundation.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import { readStableLauncherStore } from './stable-launcher-store.js';

describe('Node runtime compatibility', () => {
  it.each(['24.15.0', '24.19.0', '24.21.0', '26.11.1', '28.0.0'])('admits stable %s consistently in coordinator and launcher', (nodeVersion) => {
    const payload = lifecyclePayloadFixture('/tmp/node-runtime-policy', 'ACTIVE');
    const stableRuntime = { ...payload.launcherControl.stableRuntime, nodeVersion };
    expect(isSupportedNodeVersion(nodeVersion)).toBe(true);
    expect(StableLauncherControlV1Schema.safeParse({ ...payload.launcherControl, stableRuntime }).success).toBe(true);
    const decoded = readStableLauncherStore(
      installationLifecycleStoreCodec.encode({ ...payload, launcherControl: { ...payload.launcherControl, stableRuntime } }),
    );
    expect(decoded.launcherControl.stableRuntime.nodeVersion).toBe(nodeVersion);
  });
  it.each(['22.20.0', '24.14.9', '25.0.0', '26.0.0-rc.1', '26.0.0+build', 'v26.0.0', '26.0', '026.0.0', '26.00.0', '99999999999999999.0.0', '26.0.0\n'])(
    'rejects unsupported or ambiguous %s',
    (version) => {
      expect(isSupportedNodeVersion(version)).toBe(false);
    },
  );
});
