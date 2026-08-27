import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PosixCodexProbe } from './posix-codex-probe.js';

// The mutation gate repeatedly launches this real child-process fixture under
// sustained CPU pressure. Keep the production timeout untouched while giving
// the fixture enough scheduling headroom to test behavior rather than load.
const PROCESS_FIXTURE_TIMEOUT_MS = 10_000;

// PosixCodexProbe is the darwin/linux-only owner: its fixtures are real
// extension-less shell scripts spawned through a ':'-joined PATH plus plutil,
// which no Windows host can execute. The Windows denominator is carried by
// windows-codex-probe.test.ts, so the POSIX owner suites stay anchored to
// POSIX hosts instead of being deleted from it.
const describePosix = describe.skipIf(process.platform === 'win32');

describePosix('POSIX Codex probe', () => {
  let dir: string;
  let binDir: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-probe-'));
    binDir = join(dir, 'bin');
    mkdirSync(binDir);
    originalPath = process.env['PATH'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed instead of treating an unknown operating system as Linux', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('freebsd');
    expect(() => new PosixCodexProbe(100)).toThrow('CODEX_POSIX_PLATFORM_UNSUPPORTED: freebsd');
  });

  function installFakeCodex(script: string): void {
    const binary = join(binDir, 'codex');
    writeFileSync(binary, script);
    chmodSync(binary, 0o755);
    process.env['PATH'] = `${binDir}:${originalPath ?? ''}`;
  }

  function installFakeDesktopBundle(infoPlist: string): string {
    const applicationsDir = join(dir, 'Applications');
    const contentsDir = join(applicationsDir, 'Codex.app', 'Contents');
    mkdirSync(contentsDir, { recursive: true });
    writeFileSync(join(contentsDir, 'Info.plist'), infoPlist);
    return applicationsDir;
  }

  const VALID_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleShortVersionString</key>
  <string>0.143.2</string>
</dict>
</plist>
`;

  function createProbe(
    options: { homeDir?: string; applicationsDir?: string; codexHome?: string; cliCandidates?: readonly string[]; platform?: 'darwin' | 'linux' } = {},
  ): PosixCodexProbe {
    const homeDir = options.homeDir ?? join(dir, 'no-home');
    return new PosixCodexProbe(PROCESS_FIXTURE_TIMEOUT_MS, {
      platform: options.platform ?? 'darwin',
      homeDir,
      applicationsDir: options.applicationsDir ?? join(dir, 'no-apps'),
      codexHome: options.codexHome ?? join(homeDir, '.codex'),
      cliCandidates: options.cliCandidates ?? [],
    });
  }

  it('parses the CLI version from codex --version', async () => {
    installFakeCodex('#!/bin/sh\necho "codex-cli 0.142.0"\n');

    const probe = createProbe();
    const result = await probe.probeCodex();

    expect(result).toEqual({
      cli: { version: '0.142.0', error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    });
  });

  it('reports a missing CLI as not found, not as a probe failure', async () => {
    process.env['PATH'] = binDir;

    const probe = createProbe();
    const result = await probe.probeCodex();

    expect(result.cli).toEqual({ version: null, error: null });
  });

  it('falls back to absolute candidate locations when PATH has no codex', async () => {
    process.env['PATH'] = binDir;
    const homeDir = join(dir, 'home');
    const fallbackBin = join(homeDir, 'npm-global', 'bin');
    mkdirSync(fallbackBin, { recursive: true });
    const binary = join(fallbackBin, 'codex');
    writeFileSync(binary, '#!/bin/sh\necho "codex-cli 0.142.0"\n');
    chmodSync(binary, 0o755);

    const probe = createProbe({ homeDir, cliCandidates: [binary] });
    const result = await probe.probeCodex();

    expect(result.cli).toEqual({ version: '0.142.0', error: null });
  });

  it('reports an unresolvable absolute candidate instead of treating it as absent', async () => {
    process.env['PATH'] = binDir;
    const candidate = join(dir, 'candidate-bin', 'codex');
    mkdirSync(join(dir, 'candidate-bin'));
    symlinkSync(candidate, candidate);

    const result = await createProbe({ cliCandidates: [candidate] }).probeCodex();

    expect(result.cli.version).toBeNull();
    expect(result.cli.error).toEqual(expect.any(String));
  });

  it('runs a symlinked JS CLI candidate through the current Node runtime', async () => {
    process.env['PATH'] = binDir;
    const homeDir = join(dir, 'home');
    const packageDir = join(homeDir, 'npm-global', 'lib', 'node_modules', '@openai', 'codex', 'bin');
    mkdirSync(packageDir, { recursive: true });
    const script = join(packageDir, 'codex.js');
    writeFileSync(script, 'console.log("codex-cli 0.142.0");\n');
    const binDir2 = join(homeDir, 'npm-global', 'bin');
    mkdirSync(binDir2, { recursive: true });
    symlinkSync(join('..', 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), join(binDir2, 'codex'));

    const probe = createProbe({ homeDir, cliCandidates: [join(binDir2, 'codex')] });
    const result = await probe.probeCodex();

    expect(result.cli).toEqual({ version: '0.142.0', error: null });
  });

  it('turns a failing version command into a CLI surface error', async () => {
    installFakeCodex('#!/bin/sh\nexit 1\n');

    const probe = createProbe();
    const result = await probe.probeCodex();

    expect(result.cli.version).toBeNull();
    expect(result.cli.error).toEqual(expect.any(String));
  });

  it('turns unparseable version output into a CLI surface error', async () => {
    installFakeCodex('#!/bin/sh\necho "hello"\n');

    const probe = createProbe();
    const result = await probe.probeCodex();

    expect(result.cli).toEqual({
      version: null,
      error: expect.stringMatching(/unparseable/),
    });
  });

  it('reads the desktop bundle version through plutil', async () => {
    process.env['PATH'] = binDir;
    const applicationsDir = installFakeDesktopBundle(VALID_PLIST);

    const probe = createProbe({ applicationsDir });
    const result = await probe.probeCodex();

    expect(result.desktop).toEqual({ version: '0.143.2', error: null });
    expect(result.cli).toEqual({ version: null, error: null });
  });

  it('does not treat a Linux host as macOS when desktop-shaped files exist', async () => {
    process.env['PATH'] = binDir;
    const applicationsDir = installFakeDesktopBundle(VALID_PLIST);

    const result = await createProbe({ platform: 'linux', applicationsDir }).probeCodex();

    expect(result.desktop).toEqual({ version: null, error: null });
  });

  it('keeps CLI facts when the desktop bundle metadata is broken', async () => {
    installFakeCodex('#!/bin/sh\necho "codex-cli 0.142.0"\n');
    const applicationsDir = installFakeDesktopBundle('this is not a plist');

    const probe = createProbe({ applicationsDir });
    const result = await probe.probeCodex();

    expect(result.cli).toEqual({ version: '0.142.0', error: null });
    expect(result.desktop.version).toBeNull();
    expect(result.desktop.error).toEqual(expect.any(String));
  });

  it('detects an IDE extension directory without claiming CLI support', async () => {
    process.env['PATH'] = binDir;
    const home = join(dir, 'home');
    mkdirSync(join(home, '.vscode', 'extensions', 'openai.chatgpt-1.0.0'), { recursive: true });

    const probe = createProbe({ homeDir: home });
    const result = await probe.probeCodex();

    expect(result.cli).toEqual({ version: null, error: null });
    expect(result.ideExtensionDetected).toBe(true);
    expect(result.ideExtensionError).toBeNull();
  });

  it('reports damaged IDE extension metadata instead of disguising it as absent', async () => {
    process.env['PATH'] = binDir;
    const home = join(dir, 'home');
    mkdirSync(join(home, '.vscode'), { recursive: true });
    writeFileSync(join(home, '.vscode', 'extensions'), 'not a directory');

    const result = await createProbe({ homeDir: home }).probeCodex();

    expect(result.ideExtensionDetected).toBe(false);
    expect(result.ideExtensionError).toEqual(expect.any(String));
  });
});

describePosix('PosixCodexProbe installation identity', () => {
  it('reads the codex installation_id from the codex home', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-probe-home-'));
    const originalPath = process.env['PATH'];
    try {
      const home = join(dir, 'home');
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'installation_id'), 'codex-installation-abc\n');
      process.env['PATH'] = '';
      const probe = new PosixCodexProbe(3000, {
        platform: 'darwin',
        homeDir: home,
        applicationsDir: join(dir, 'no-apps'),
        codexHome: join(home, '.codex'),
        cliCandidates: [],
      });
      const result = await probe.probeCodex();
      expect(result.codexInstallationId).toBe('codex-installation-abc');
      expect(result.codexInstallationIdError).toBeNull();
    } finally {
      process.env['PATH'] = originalPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an unreadable installation identity instead of treating it as absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-probe-home-'));
    const originalPath = process.env['PATH'];
    try {
      const home = join(dir, 'home');
      mkdirSync(join(home, '.codex', 'installation_id'), { recursive: true });
      process.env['PATH'] = '';
      const result = await new PosixCodexProbe(3000, {
        platform: 'darwin',
        homeDir: home,
        applicationsDir: join(dir, 'no-apps'),
        codexHome: join(home, '.codex'),
        cliCandidates: [],
      }).probeCodex();
      expect(result.codexInstallationId).toBeNull();
      expect(result.codexInstallationIdError).toEqual(expect.any(String));
    } finally {
      process.env['PATH'] = originalPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
