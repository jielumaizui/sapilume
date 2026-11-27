import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  agentPackagePin,
  claudeNativeInventory,
  claudeNativePin,
  fetchPinnedArtifactResponse,
  hermesFrozenInventory,
  hermesFrozenPin,
  pinnedArtifactDownloadTimeoutMs,
  readExactResponse,
  verifyArtifact,
  windowsPowerShellEnvironment,
} from './install-p2-windows-agent.mjs';
import { readAgentLockInventory } from './p2-windows-agent-inventory.mjs';

test('freezes every synthetic npm Agent CLI to one canonical artifact identity', () => {
  const suites = ['cline', 'codex', 'openclaw', 'opencode'];
  for (const suite of suites) {
    const pin = agentPackagePin(suite);
    assert.ok(pin);
    assert.match(pin.inventorySha256, /^[a-f0-9]{64}$/u);
    const contract = readAgentLockInventory(suite);
    assert.equal(contract.digest, pin.inventorySha256);
    assert.match(contract.inventory.root.integrity, /^sha512-[A-Za-z0-9+/]+=*$/u);
    assert.match(contract.inventory.root.resolved, /^https:\/\/registry\.npmjs\.org\//u);
  }
  assert.equal(agentPackagePin('claude-code'), null);
  assert.equal(agentPackagePin('core-lifecycle'), null);
  assert.deepEqual(agentPackagePin('codex'), {
    executable: 'codex.cmd',
    inventorySha256: '5a081bc320d1b22bdc2300b5b087dc300e8d46ca329e9ba8878a111689b77bf8',
  });
  assert.deepEqual(readAgentLockInventory('codex').inventory.root, {
    integrity: 'sha512-yG3sPWNda/2YAIQIDq9MrrjoCTIQ7rxYM5IasrG3VBcuhCLTkgeg/JzqmJq1V98RE4MJ5jCxDXXQlOjrditFRw==',
    name: '@openai/codex',
    resolved: 'https://registry.npmjs.org/@openai/codex/-/codex-0.146.0.tgz',
    version: '0.146.0',
  });
});

test('locks the Cline JKS library to the official Forge fix and retains supported platform artifacts', () => {
  const { inventory } = readAgentLockInventory('cline');
  assert.deepEqual(
    inventory.packages.filter(({ name }) => name === 'node-forge'),
    [
      {
        integrity: 'sha512-T6VRRpF3+czIGcXW/LOeoD7Ej28d8CF1UMEAbJyJRUtYMvyXAgxUPW2kbUibumvV9LiUQAznJOFyeYclzSJMMg==',
        name: 'node-forge',
        resolved: 'https://registry.npmjs.org/node-forge/-/node-forge-1.4.4.tgz',
        version: '1.4.4',
      },
    ],
  );
  for (const name of ['@cline/cli-darwin-arm64', '@cline/cli-darwin-x64', '@cline/cli-windows-x64']) {
    const artifacts = inventory.packages.filter((artifact) => artifact.name === name);
    assert.equal(artifacts.length, 1, `missing official platform artifact: ${name}`);
    assert.equal(artifacts[0].version, inventory.root.version);
  }
});

test('locks the Cline MCP Hono dependency to the official static-path fix', () => {
  const { inventory } = readAgentLockInventory('cline');
  assert.deepEqual(
    inventory.packages.filter(({ name }) => name === 'hono'),
    [
      {
        integrity: 'sha512-h9UsguqfVk4kjUwLvQpHOmOaJpW10jz9lp8bvKUUa04wJG/fabKFBqXZ06D6LFaeKQZtUZRVeg0gfkTTEsX7Mw==',
        name: 'hono',
        resolved: 'https://registry.npmjs.org/hono/-/hono-4.13.21.tgz',
        version: '4.13.21',
      },
    ],
  );
});

test('freezes Claude Code to the official signed Windows x64 native release', () => {
  const pin = claudeNativePin();
  assert.equal(pin.version, '2.1.231');
  assert.equal(pin.executable, 'claude.exe');
  assert.equal(pin.binary.bytes, 307_186_848);
  assert.equal(pin.binary.sha256, '99dbf97ef1b03ca94db818977bfc0970889bb5bbe6e981405a55f225d0fbf603');
  assert.match(pin.binary.url, /^https:\/\/downloads\.claude\.ai\/claude-code-releases\//u);
  assert.equal(pin.signer, 'CN="Anthropic, PBC"');
  assert.equal(claudeNativeInventory().digest, 'ee278da49e88fa9ad3085b37371ff070bab615d05eba2578b2ff3783b65e04fb');
});

test('freezes the Hermes source tree and offline runtime inventory', () => {
  const pin = hermesFrozenPin();
  assert.equal(pin.releaseTag, 'v0.22.0');
  assert.equal(pin.releaseTagObject, '84094bd903791c35867605e28e25075baa293adc');
  assert.match(pin.commit, /^[0-9a-f]{40}$/u);
  assert.equal(pin.tree, 'db5008d95cf6ae7db6363978864fb2520bf44393');
  assert.equal(pin.uvLockSha256, '7f337b67943cbb287651761c8b40a2d8e1e595b5aff47dd7deb2683717c3be41');
  assert.equal(pin.uv.version, '0.11.26');
  assert.equal(pin.python.version, '3.14.8');
  assert.equal(hermesFrozenInventory().digest, '981bbebe0d898f6ad58ca1981bdb522c0439167c3fb039a4f97503c3692bd266');
});

test('artifact verification rejects either digest drift or byte-count drift', () => {
  const bytes = Buffer.from('exact artifact', 'utf8');
  const digest = 'bb655470961f968ede2e5cc439f4472fd1d4ba19e762b9aa71a9f4b90567c7b0';
  assert.equal(verifyArtifact(bytes, bytes.length, 'sha256', digest), true);
  assert.equal(verifyArtifact(bytes, bytes.length + 1, 'sha256', digest), false);
  assert.equal(verifyArtifact(Buffer.from('drift'), 5, 'sha256', digest), false);
});

test('artifact download deadlines scale with pinned size under one bounded throughput policy', () => {
  assert.equal(pinnedArtifactDownloadTimeoutMs(2_025), 30_004);
  assert.equal(pinnedArtifactDownloadTimeoutMs(24_928_660), 77_548);
  assert.equal(pinnedArtifactDownloadTimeoutMs(307_186_848), 615_913);
  assert.equal(pinnedArtifactDownloadTimeoutMs(1024 ** 4), 720_000);
  assert.throws(() => pinnedArtifactDownloadTimeoutMs(0), /byte count was invalid/u);
  assert.throws(() => pinnedArtifactDownloadTimeoutMs(1.5), /byte count was invalid/u);
});

test('download response owner bounds streamed bytes before buffering an artifact', async () => {
  const exact = Buffer.from('exact artifact', 'utf8');
  assert.deepEqual(await readExactResponse(new Response(exact), exact.length), exact);

  let advertisedMismatchCancelled = false;
  await assert.rejects(
    readExactResponse(
      new Response(
        new ReadableStream({
          cancel() {
            advertisedMismatchCancelled = true;
          },
        }),
        { headers: { 'content-length': String(exact.length + 1) } },
      ),
      exact.length,
    ),
    /advertised byte count did not match/u,
  );
  assert.equal(advertisedMismatchCancelled, true);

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
  assert.equal(oversized.body.locked, false);

  const interrupted = new Response(
    new ReadableStream({
      pull() {
        const error = new Error('body stalled');
        error.code = 'UND_ERR_BODY_TIMEOUT';
        throw error;
      },
    }),
  );
  await assert.rejects(readExactResponse(interrupted, exact.length), /P2_WINDOWS_AGENT_INSTALL_FAILED: download transport failed.*BODY_TIMEOUT/u);
  assert.equal(interrupted.body.locked, false);
});

test('download response preserves byte-limit and cancellation failures and releases its reader', async () => {
  const cancellationFailure = new Error('response cancellation failed');
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(2));
      },
      cancel() {
        throw cancellationFailure;
      },
    }),
  );
  await assert.rejects(readExactResponse(response, 1), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.match(error.errors[0].message, /exceeded its pre-pinned byte count/u);
    assert.equal(error.errors[1], cancellationFailure);
    return true;
  });
  assert.equal(response.body.locked, false);
});

test('pinned artifact downloads follow bounded HTTPS redirects without permitting protocol downgrade', async () => {
  const requests = [];
  const signal = new AbortController().signal;
  const response = await fetchPinnedArtifactResponse('https://downloads.example.test/artifact', signal, async (url, init) => {
    requests.push({ url: String(url), redirect: init.redirect });
    assert.equal(init.signal, signal);
    if (requests.length === 1) {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example.test/artifact' } });
    }
    return new Response('exact artifact', { status: 200 });
  });
  assert.equal(await response.text(), 'exact artifact');
  assert.deepEqual(requests, [
    { url: 'https://downloads.example.test/artifact', redirect: 'manual' },
    { url: 'https://cdn.example.test/artifact', redirect: 'manual' },
  ]);

  await assert.rejects(
    fetchPinnedArtifactResponse(
      'https://downloads.example.test/artifact',
      signal,
      async () => new Response(null, { status: 302, headers: { location: 'http://cdn.example.test/artifact' } }),
    ),
    /HTTPS/u,
  );

  await assert.rejects(
    fetchPinnedArtifactResponse(
      'https://downloads.example.test/artifact',
      signal,
      async () => new Response(null, { status: 302, headers: { location: 'https://cdn.example.test/artifact' } }),
    ),
    /redirect limit/u,
  );

  await assert.rejects(fetchPinnedArtifactResponse('https://downloads.example.test/artifact'), /deadline signal was invalid/u);
  await assert.rejects(
    fetchPinnedArtifactResponse('https://downloads.example.test/artifact', signal, async () => {
      const error = new Error('connection stalled');
      error.code = 'UND_ERR_CONNECT_TIMEOUT';
      throw error;
    }),
    /P2_WINDOWS_AGENT_INSTALL_FAILED: download transport failed.*CONNECT_TIMEOUT/u,
  );
});

test('prefetches each complete npm lock and then installs it offline', () => {
  const source = readFileSync(new URL('./install-p2-windows-agent.mjs', import.meta.url), 'utf8');
  assert.match(source, /'--verified-agent-lock'/u);
  assert.match(source, /'fetch', 'fetch', '--prod', '--frozen-lockfile'/u);
  assert.match(source, /'install', 'install', '--prod', '--frozen-lockfile'.*'--offline'/su);
  assert.match(source, /contract\.digest !== pin\.inventorySha256/u);
  assert.match(
    source,
    /checkEnvironment\[pathKey\] = `\$\{dirname\(process\.execPath\)\}\$\{delimiter\}\$\{checkEnvironment\[pathKey\] \?\? ''\}`/u,
    'the CLI version check does not run under the published Node runtime',
  );
});

test('pins LF checkout config for the Hermes installer child without touching host git config', () => {
  const source = readFileSync(new URL('./install-p2-windows-agent.mjs', import.meta.url), 'utf8');
  assert.match(source, /GIT_CONFIG_GLOBAL: gitConfig/u, 'Hermes installer child does not pin a Sapilume-owned global git config');
  assert.match(
    source,
    /writeFileSync\(gitConfig, '\[core\]\\n\\tautocrlf = false\\n\\tlongpaths = true\\n'/u,
    'the pinned global git config does not disable autocrlf and enable Windows long paths',
  );
  assert.match(source, /'core\.longpaths=true'/u, 'Hermes checkout does not override ambient Git configuration with Windows long paths');
  assert.doesNotMatch(source, /GIT_CONFIG_COUNT/u, 'env-pair git config survives in the Hermes child but the pinned installer clobbers it');
  assert.doesNotMatch(source, /'--no-install-project'/u, 'Hermes prefetch must include the pinned PEP 517 build requirements');
  assert.match(source, /UV_PROJECT_ENVIRONMENT: join\(prefix, 'hermes-prefetch-venv'\)/u);
  assert.match(source, /const clone = join\(prefix, 'hermes-agent'\)/u, 'Hermes executable is not owned by the verified Agent prefix');
  assert.doesNotMatch(source, /join\(process\.env\.HERMES_HOME, 'hermes-agent'\)/u, 'Hermes configuration home still owns program files');
  assert.match(source, /'--frozen', '--offline'/u);
  assert.ok(source.includes("'fetch', '--depth=1', 'origin', `${releaseRef}:${releaseRef}`"), 'Hermes runtime is missing its official release tag');
  assert.ok(source.includes("'rev-parse', releaseRef], gitEnvironment) !== HERMES_PIN.releaseTagObject"), 'Hermes tag object is not authenticated');
  assert.ok(source.includes("'rev-parse', `${releaseRef}^{}`], gitEnvironment) !== HERMES_PIN.commit"), 'Hermes tag is not bound to the frozen commit');
  assert.ok(source.includes('versionBanner?.startsWith(`Hermes Agent v${HERMES_PIN.releaseTag.slice(1)} (`)'), 'Hermes native release version is not checked');
  assert.match(
    source,
    /run\(hermes, \['plugins', 'list', '--enabled', '--user', '--json'\], \{ \.\.\.offlineEnvironment, HERMES_HOME: validationHome \}\)/u,
    'Hermes runtime-owned checkout state is not settled before the installation tree is sealed',
  );
  assert.match(source, /\.bytecode-fingerprint'[\s\S]*?`git:HEAD:\$\{HERMES_PIN\.commit\}`/u, 'Hermes runtime fingerprint is not pinned');
  assert.match(source, /'hermes-prefetch-venv'\), validationHome, gitConfig/u, 'Hermes validation home is not removed before sealing evidence');
  assert.doesNotMatch(source, /'-File',\s*installer/u, 'the upstream installer with its unlocked fallback is still executable');
});

test('runs Windows suites through the canonical cell process owner without forwarding pnpm option delimiters into the suite owner', () => {
  const workflow = readFileSync(new URL('../.github/workflows/p2-windows-reusable.yml', import.meta.url), 'utf8');
  assert.match(workflow, /-Stage suite[\s\S]*?'scripts\/run-locked-pnpm\.mjs',[\s\S]*?'--', 'run', 'check:p2-windows-ci', '\$\{\{ inputs\.suite \}\}'/u);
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
