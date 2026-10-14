import { describe, expect, it } from 'vitest';
import { stableVersionAtLeast } from '../../support/stable-version.js';
import { CLAUDE_CODE_COMPATIBILITY_POLICY, claudeCodeObservedState } from '../claude-code/claude-code-observation.js';
import { ClaudeCodeInstallationProbe } from '../claude-code/platform/claude-code-probe.js';
import { CLINE_COMPATIBILITY_POLICY, clineObservedState } from '../cline/cline-observation.js';
import { ClineInstallationProbe } from '../cline/platform/cline-probe.js';
import { parseCodexVersionOutput } from '../codex/platform/codex-probe-support.js';
import { HERMES_COMPATIBILITY_POLICY, hermesObservedState } from '../hermes/hermes-observation.js';
import { HermesInstallationProbe } from '../hermes/platform/hermes-probe.js';
import { openClawObservedState } from '../openclaw/openclaw-observation.js';
import { OPENCODE_COMPATIBILITY_POLICY, openCodeObservedState } from '../opencode/opencode-observation.js';
import { OpenCodeInstallationProbe } from '../opencode/platform/opencode-probe.js';

const plugin = { configured: false, definitionDigest: null, damaged: false, error: null };
const link = { binding: null, session: null };
const detection = (version: string) => ({ cli: { version, error: null }, installationId: null, installationIdError: null });

describe('Agent stable release admission', () => {
  it('admits current releases through their actual observation policies while still requiring native plugin setup', () => {
    expect(claudeCodeObservedState(detection('2.1.299'), plugin, CLAUDE_CODE_COMPATIBILITY_POLICY, link).state).toBe('CONNECTING');
    expect(clineObservedState(detection('3.0.71'), plugin, CLINE_COMPATIBILITY_POLICY, link).state).toBe('CONNECTING');
    expect(openClawObservedState(detection('2026.10.3'), plugin, link).state).toBe('CONNECTING');
    expect(hermesObservedState(detection('0.22.0'), plugin, HERMES_COMPATIBILITY_POLICY, link).state).toBe('CONNECTING');
    expect(openCodeObservedState(detection('1.19.0'), plugin, OPENCODE_COMPATIBILITY_POLICY, link).state).toBe('CONNECTING');
  });
  it.each(['3.0.60', '3.0.71-rc.1', 'v3.0.71', '03.0.71', '99999999999999999.0.0'])('keeps stale and malformed Cline %s inadmissible', (version) => {
    expect(clineObservedState(detection(version), plugin, CLINE_COMPATIBILITY_POLICY, link).state).toBe('INCOMPATIBLE');
  });
  it.each(['09.0.0', '99999999999999999.0.0', '9.0.0-rc.1'])('rejects malformed injected native observations %s', (version) => {
    expect(claudeCodeObservedState(detection(version), plugin, CLAUDE_CODE_COMPATIBILITY_POLICY, link).state).toBe('INCOMPATIBLE');
    expect(hermesObservedState(detection(version), plugin, HERMES_COMPATIBILITY_POLICY, link).state).toBe('INCOMPATIBLE');
    expect(openCodeObservedState(detection(version), plugin, OPENCODE_COMPATIBILITY_POLICY, link).state).toBe('INCOMPATIBLE');
  });
  it('compares release components numerically without a newest-version ceiling', () => {
    expect(stableVersionAtLeast('2026.10.3', '2026.9.9')).toBe(true);
    expect(stableVersionAtLeast('2026.9.10', '2026.10.3')).toBe(false);
    expect(stableVersionAtLeast('4.0.0', '3.0.61')).toBe(true);
    expect(stableVersionAtLeast(null, '3.0.61')).toBe(false);
  });
});

describe('native CLI version identity', () => {
  const absent = '/sapilume-absent-version-test-owner';
  it.each(['9.0.0-rc.1', '09.0.0', '999999999999999999.0.0', 'warning: requires 9.0.0'])('rejects non-release output %s before admission', async (output) => {
    const versionRunner = async () => ({ output, error: null });
    const results = await Promise.all([
      new ClaudeCodeInstallationProbe(100, { claudeDir: absent, versionRunner }).probeClaudeCode(),
      new ClineInstallationProbe(100, { pluginDir: absent, versionRunner }).probeCline(),
      new HermesInstallationProbe(100, { pluginDir: absent, versionRunner }).probeHermes(),
      new OpenCodeInstallationProbe(100, { pluginDir: absent, versionRunner }).probeOpenCode(),
    ]);
    for (const result of results) expect(result.cli).toMatchObject({ version: null, error: expect.stringContaining('unparseable') });
    expect(parseCodexVersionOutput(`codex-cli ${output}`)).toBeNull();
  });
  it.each(['2026.10.3', '2026.10.3-2', '2027.1.1-1'])('admits official-format OpenClaw stable revisions %s', (version) => {
    expect(openClawObservedState(detection(version), plugin, link).state).toBe('CONNECTING');
  });
  it.each(['2026.10.3-beta.1', '2026.10.3-02', '2026.10.3-999999999999999999'])('rejects invalid OpenClaw revision %s', (version) => {
    expect(openClawObservedState(detection(version), plugin, link).state).toBe('INCOMPATIBLE');
  });
  it('requires Hermes exact-output turn identity, introduced in 0.21.4', () => {
    expect(hermesObservedState(detection('0.21.3'), plugin, HERMES_COMPATIBILITY_POLICY, link).state).toBe('INCOMPATIBLE');
    expect(hermesObservedState(detection('0.21.4'), plugin, HERMES_COMPATIBILITY_POLICY, link).state).toBe('CONNECTING');
  });
});
