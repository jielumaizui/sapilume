import { describe, expect, it } from 'vitest';
import { CLINE_COMPATIBILITY_POLICY, clineObservedState } from '../cline/cline-observation.js';
import { openClawObservedState } from '../openclaw/openclaw-observation.js';
import { HERMES_COMPATIBILITY_POLICY, hermesObservedState } from '../hermes/hermes-observation.js';
import { OPENCODE_COMPATIBILITY_POLICY, openCodeObservedState } from '../opencode/opencode-observation.js';
import { CLAUDE_CODE_COMPATIBILITY_POLICY, claudeCodeObservedState } from '../claude-code/claude-code-observation.js';
import { stableVersionAtLeast } from '../../support/stable-version.js';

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
  it('compares release components numerically without a newest-version ceiling', () => {
    expect(stableVersionAtLeast('2026.10.3', '2026.9.9')).toBe(true);
    expect(stableVersionAtLeast('2026.9.10', '2026.10.3')).toBe(false);
    expect(stableVersionAtLeast('4.0.0', '3.0.61')).toBe(true);
    expect(stableVersionAtLeast(null, '3.0.61')).toBe(false);
  });
});
