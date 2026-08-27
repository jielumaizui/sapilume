import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { agentPackagePin, hermesInstallerPin, readExactResponse, verifyArtifact, windowsPowerShellEnvironment } from './install-p2-windows-agent.mjs';

test('freezes every synthetic npm Agent CLI to one canonical artifact identity', () => {
  const suites = ['claude-code', 'cline', 'codex', 'openclaw', 'opencode'];
  for (const suite of suites) {
    const pin = agentPackagePin(suite);
    assert.ok(pin);
    assert.match(pin.url, /^https:\/\/registry\.npmjs\.org\//u);
    assert.match(pin.integrity, /^sha512-[A-Za-z0-9+/]+=*$/u);
    assert.ok(Number.isSafeInteger(pin.bytes) && pin.bytes > 0);
  }
  assert.equal(agentPackagePin('core-lifecycle'), null);
});

test('freezes the Hermes installer script before it can execute', () => {
  const pin = hermesInstallerPin();
  assert.match(pin.commit, /^[0-9a-f]{40}$/u);
  assert.equal(pin.bytes, 235_757);
  assert.equal(pin.sha256, '74225bf244253bfa5bc2b1d16fa3bb8618e199a53d1c0344b37ab9930696d3ba');
});

test('artifact verification rejects either digest drift or byte-count drift', () => {
  const bytes = Buffer.from('exact artifact', 'utf8');
  const digest = 'bb655470961f968ede2e5cc439f4472fd1d4ba19e762b9aa71a9f4b90567c7b0';
  assert.equal(verifyArtifact(bytes, bytes.length, 'sha256', digest), true);
  assert.equal(verifyArtifact(bytes, bytes.length + 1, 'sha256', digest), false);
  assert.equal(verifyArtifact(Buffer.from('drift'), 5, 'sha256', digest), false);
});

test('download response owner bounds streamed bytes before buffering an artifact', async () => {
  const exact = Buffer.from('exact artifact', 'utf8');
  assert.deepEqual(await readExactResponse(new Response(exact), exact.length), exact);

  await assert.rejects(
    readExactResponse(new Response(exact, { headers: { 'content-length': String(exact.length + 1) } }), exact.length),
    /advertised byte count did not match/u,
  );

  let cancelled = false;
  const oversized = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
      start(controller) {
        controller.enqueue(Buffer.alloc(exact.length + 1));
      },
    }),
  );
  await assert.rejects(readExactResponse(oversized, exact.length), /exceeded its pre-pinned byte count/u);
  assert.equal(cancelled, true);
});

test('runs the pinned package build scripts only for the exact pinned package inside the isolated prefix PATH', () => {
  const source = readFileSync(new URL('./install-p2-windows-agent.mjs', import.meta.url), 'utf8');
  assert.match(source, /`--allow-build=\$\{pin\.name\}`/u, 'pinned package build scripts are not explicitly approved');
  assert.match(source, /pin\.integrity,\r?\n\s+pin\.name,/u, 'the verified package contract does not bind the pinned package name');
  assert.match(
    source,
    /childEnvironment\[pathKey\] = `\$\{prefix\}\$\{delimiter\}\$\{childEnvironment\[pathKey\] \?\? ''\}`/u,
    'the pnpm child does not inherit the isolated prefix on PATH',
  );
  assert.match(
    source,
    /checkEnvironment\[pathKey\] = `\$\{dirname\(process\.execPath\)\}\$\{delimiter\}\$\{checkEnvironment\[pathKey\] \?\? ''\}`/u,
    'the CLI version check does not run under the published Node runtime',
  );
});

test('pins LF checkout config for the Hermes installer child without touching host git config', () => {
  const source = readFileSync(new URL('./install-p2-windows-agent.mjs', import.meta.url), 'utf8');
  assert.match(source, /GIT_CONFIG_GLOBAL: gitConfig/u, 'Hermes installer child does not pin a Sapilume-owned global git config');
  assert.match(source, /writeFileSync\(gitConfig, '\[core\]\\n\\tautocrlf = false\\n'/u, 'the pinned global git config does not disable autocrlf');
  assert.doesNotMatch(source, /GIT_CONFIG_COUNT/u, 'env-pair git config survives in the Hermes child but the pinned installer clobbers it');
});

test('runs Windows suites without forwarding pnpm option delimiters into the suite owner', () => {
  const workflow = readFileSync(new URL('../.github/workflows/p2-windows-reusable.yml', import.meta.url), 'utf8');
  assert.match(workflow, /run check:p2-windows-ci '\$\{\{ inputs\.suite \}\}'/u);
  assert.doesNotMatch(workflow, /run check:p2-windows-ci --/u);
});

test('pins Windows PowerShell children to the built-in module owner', () => {
  const ambient = { PSModulePath: 'C:\\foreign-modules', UNRELATED: 'preserved' };
  const child = windowsPowerShellEnvironment(ambient, 'C:\\Windows', { GIT_CONFIG_COUNT: '1' });
  assert.equal(child.PSModulePath, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules');
  assert.equal(child.UNRELATED, 'preserved');
  assert.equal(child.GIT_CONFIG_COUNT, '1');
  assert.equal(ambient.PSModulePath, 'C:\\foreign-modules');
});
