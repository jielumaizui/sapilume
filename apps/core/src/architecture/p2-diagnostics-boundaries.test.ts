import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (relative: string) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

describe('P2-06G diagnostics owner boundaries', () => {
  it('registers each diagnostics schema and route only in the diagnostics vertical', () => {
    const server = source('adapters/loopback-http/server.ts');
    const systemRoutes = source('adapters/loopback-http/system-routes.ts');
    const systemContract = source('adapters/loopback-http/contracts/system.ts');
    const diagnosticsRoutes = source('adapters/loopback-http/diagnostics-routes.ts');
    const diagnosticsContract = source('adapters/loopback-http/contracts/diagnostics.ts');
    expect(server.match(/registerDiagnosticsRoutes\(controlCenterRoutes\)/gu)).toHaveLength(1);
    expect(diagnosticsRoutes.match(/\/api\/v1\/diagnostics\//gu)).toHaveLength(4);
    expect(systemRoutes).not.toContain('/api/v1/diagnostics/');
    expect(systemContract).not.toContain('DiagnosticsFullResponseSchema');
    expect(diagnosticsContract.match(/export const DiagnosticsFullResponseSchema/gu)).toHaveLength(1);
  });

  it('has no auto-fix, arbitrary SQL input, Agent-profile fallback or second process supervisor', () => {
    const doctor = source('composition/doctor.ts');
    const child = source('support/diagnostic-sqlite-child.ts');
    const runner = source('support/diagnostic-runner.ts');
    expect(doctor).not.toMatch(/FileCodexPluginProbe|CODEX_HOME|probeCodexPlugin/gu);
    expect(child).not.toMatch(/request\.sql|sql:\s*z\./gu);
    expect(child).not.toMatch(/TEST_NATIVE_HANG|SAPILUME_DIAGNOSTIC_TEST/gu);
    const hangFixture = source('test-support/diagnostic-sqlite-hang-child.mjs');
    expect(hangFixture).toContain("z.enum(['NATIVE_CALL', 'BEFORE_OUTPUT', 'AFTER_OUTPUT'])");
    expect(child.match(/assertBoundCut\(/gu)).toHaveLength(5);
    expect(child).toContain('dl_portable_archive_operations');
    expect(child).toContain('dl_portable_restore_operations');
    expect(child).not.toMatch(/node:(?:net|http|https|worker_threads|child_process)|fetch\(|from ['"][^'"]*(?:remote-model|cognition-model)|sqlite-vec/gu);
    expect(runner).toContain("from '../composition/bounded-child-process.js'");
    expect(runner).toMatch(/'--permission',\s*'--allow-addons'/u);
    expect(runner).toContain('stdoutLimitBytes: 256 * 1024');
    expect(runner).not.toMatch(/spawn\(|\.kill\(/gu);
    expect(runner.match(/Promise\.race/gu)).toHaveLength(1);
    expect(`${doctor}\n${child}\n${runner}`).not.toMatch(/doctor --fix|autoFix|\/fix['"]/gu);
    const rootPackage = readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8');
    expect(rootPackage).toContain('&& pnpm test:performance:p2-platform-reliability');
    expect(readFileSync(new URL('../../../../scripts/p2-platform-reliability-gate.mjs', import.meta.url), 'utf8')).toContain("'p2-diagnostics-gate.mjs'");
    const sessionProvider = readFileSync(new URL('../../../control-center/src/session/SessionProvider.tsx', import.meta.url), 'utf8');
    expect(sessionProvider).not.toMatch(/recheckDiagnostics|fullRecheck|diagnosticsClient/gu);
    const readModel = source('support/diagnostics-read-model.ts');
    expect(doctor).toContain("from '../support/diagnostic-catalog.js'");
    const catalog = source('support/diagnostic-catalog.ts');
    expect(readModel).toContain("from './diagnostic-catalog.js'");
    expect(catalog.match(/new DiagnosticRegistry</gu)).toHaveLength(1);
    expect(catalog).toContain("checkId: 'ONLINE_SUMMARY'");
    expect(catalog).toMatch(/checkId:\s*'ONLINE_SUMMARY',[\s\S]*?area:\s*'RUNTIME',[\s\S]*?mode:\s*'ONLINE',[\s\S]*?cost:\s*'SUMMARY'/u);
    expect(catalog).toContain("checkId: 'OFFLINE_STATE'");
    expect(readModel).not.toContain('new DiagnosticRegistry');
    expect(readModel).toMatch(/reasonCode:\s*'STALE_RETRY_REQUIRED',[\s\S]*?recoveryAction:\s*'RETRY' as const/u);
    const supportRedaction = source('composition/support-redaction.ts');
    expect(supportRedaction).toContain('SupportBundleEnvelopeSchema.safeParse');
    expect(doctor).toContain('new InstallationLifecycleStore(options.lifecycle.storePath)');
    const root = source('composition/root.ts');
    expect(root).toContain("realpathSync.native(join(lifecycle.pair.executableRoot, 'core', 'diagnostic-sqlite-child.mjs'))");
    expect(root).toContain('dataRoot: realpathSync.native(active.dataDir)');
    expect(readModel).toContain("realpathSync.native(mkdtempSync(join(this.lifecycle.temporaryRoot, 'run-')))");
  });
});
