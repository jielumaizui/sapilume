import { describe, expect, it } from 'vitest';
import { OpenClawInstallationProbe } from './openclaw-probe.js';

function probeVersion(output: string) {
  return new OpenClawInstallationProbe(1_000, {
    pluginRoot: 'absent-openclaw-plugin-root',
    versionRunner: async () => ({ output, error: null }),
  }).probeOpenClaw();
}

describe('OpenClaw installation version probe', () => {
  it('accepts the official version plus commit suffix without widening the reported version', async () => {
    await expect(probeVersion('OpenClaw 2026.9.4 (3a9d69d)\n')).resolves.toMatchObject({
      cli: { version: '2026.9.4', error: null },
    });
  });

  it('rejects an arbitrary suffix instead of accepting a version prefix', async () => {
    await expect(probeVersion('OpenClaw 2026.9.4 foreign-build')).resolves.toMatchObject({
      cli: { version: null, error: expect.stringContaining('unparseable openclaw --version output') },
    });
  });
});
