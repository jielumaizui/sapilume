import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { secureNativeFiles as native } from '../../packages/agent-connector-bridge/dist/secure-native-files.js';

const input = JSON.parse(process.argv[2]);
const { root, operation, kind } = input;
const content = 'synthetic bytes';
const leaf = join(root, 'leaf');
const published = join(root, '.published-race');
const identityArguments = (identity) => [identity.dev, identity.ino, identity.size, identity.mtimeNs, identity.changeNs];
const descriptors = () => readdirSync('/dev/fd').sort();

function invoke(identity, parent) {
  const args = identityArguments(identity);
  const singleLink = kind !== 'linked-allowed';
  switch (operation) {
    case 'append-control':
      return native.appendBoundedFile(leaf, '\nappend\n', 1024, 128);
    case 'read':
      return native.readFile(leaf, kind === 'oversized' ? content.length - 1 : 1024);
    case 'lock':
      return native.lockRegularFile(leaf, kind === 'wrong-bytes' ? 'wrong' : content);
    case 'replace':
      return native.replaceFileIfExact(leaf, kind === 'wrong-bytes' ? 'wrong' : content, 'replacement');
    case 'create-existing':
      return native.createFileIfMissingOrExact(leaf, kind === 'wrong-bytes' ? 'wrong' : content, parent.dev, parent.ino);
    case 'remove-exact':
      return native.removeFileIfExact(leaf, kind === 'wrong-bytes' ? 'wrong' : content, parent.dev, parent.ino);
    case 'describe':
      return native.describeOwnerOnlyRegularFile(leaf, singleLink);
    case 'stabilize':
      return native.stabilizeOwnerOnlyScratchRegularFile(leaf, singleLink);
    case 'open-owner':
      return native.openOwnerOnlyRegularFile(leaf, ...args, singleLink);
    case 'remove-owner':
      return native.removeOwnerOnlyRegularFile(leaf, ...args);
    case 'remove-artifact':
      return native.removeOwnerOnlyArtifactRegularFile(leaf, ...args, false);
    case 'publish':
      return native.publishOwnerOnlyRegularFile(leaf, published, ...args, parent.dev, parent.ino);
    case 'sync':
      return native.syncRegularFile(leaf);
    case 'open-regular-control':
      return native.openRegularFileNoFollow(leaf, ...args, singleLink);
    default:
      throw new Error(`Unknown native operation: ${operation}`);
  }
}

async function nativeCase() {
  writeFileSync(leaf, content, { mode: 0o600 });
  const parent = native.describeDirectory(root, false);
  let identity = native.describeOwnerOnlyRegularFile(leaf, true);
  let peer = null;
  let socket = null;
  if (['fifo', 'fifo-writer', 'symlink', 'directory', 'socket', 'identity'].includes(kind)) {
    renameSync(leaf, join(root, 'retained'));
    if (kind.startsWith('fifo')) {
      execFileSync('mkfifo', ['-m', '600', leaf]);
      if (kind === 'fifo-writer') peer = openSync(leaf, constants.O_RDWR | constants.O_NONBLOCK);
    } else if (kind === 'symlink') symlinkSync(join(root, 'retained'), leaf);
    else if (kind === 'directory') mkdirSync(leaf);
    else if (kind === 'identity') writeFileSync(leaf, content, { mode: 0o600 });
    else {
      socket = createServer();
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.listen(leaf, resolve);
      });
    }
  } else if (kind === 'mode') chmodSync(leaf, 0o644);
  else if (kind.startsWith('linked')) linkSync(leaf, join(root, 'retained'));
  if (kind === 'linked-allowed') identity = native.describeOwnerOnlyRegularFile(leaf, false);
  const before = descriptors();
  try {
    process.stdout.write('ENTER\n');
    const rejected = !['regular', 'linked-allowed', 'lock-contention'].includes(kind);
    if (rejected) {
      for (let index = 0; index < 32; index += 1) {
        if (kind === 'published-race' && existsSync(published)) rmSync(published);
        // A link/unlink changes ctime; each publish attempt uses the current exact staging identity.
        const current = kind === 'published-race' ? native.describeOwnerOnlyRegularFile(leaf, true) : identity;
        assert.throws(
          () => invoke(current, parent),
          (error) =>
            error instanceof Error &&
            typeof error.code === 'string' &&
            (kind === 'busy' ? error.code === 'CONNECTOR_PATH_BUSY' : error.code.startsWith('CONNECTOR_PATH_')),
        );
      }
      assert.equal(existsSync(leaf), true);
      if (['fifo', 'fifo-writer'].includes(kind)) assert.equal(lstatSync(leaf).isFIFO(), true);
      if (kind === 'published-race') {
        assert.equal(lstatSync(published).isFIFO(), true);
        assert.equal(readFileSync(leaf, 'utf8'), content);
      }
      if (existsSync(join(root, 'retained'))) assert.equal(readFileSync(join(root, 'retained'), 'utf8'), content);
      if (['identity', 'mode', 'linked', 'wrong-bytes', 'oversized'].includes(kind)) assert.equal(readFileSync(leaf, 'utf8'), content);
    } else {
      const result = invoke(identity, parent);
      if (['lock', 'open-owner', 'open-regular-control'].includes(operation)) {
        try {
          assert.equal(fstatSync(result).isFile(), true);
          if (kind === 'lock-contention') assert.throws(() => native.lockRegularFile(leaf, content), /CONNECTOR_PATH_BUSY/);
        } finally {
          closeSync(result);
        }
        if (kind === 'lock-contention') closeSync(native.lockRegularFile(leaf, content));
      }
      if (operation === 'read') assert.equal(result.content, content);
      if (operation === 'create-existing') assert.equal(result, false);
      if (['remove-exact', 'remove-owner', 'remove-artifact'].includes(operation)) assert.equal(existsSync(leaf), false);
      else
        assert.equal(readFileSync(leaf, 'utf8'), operation === 'replace' ? 'replacement' : operation === 'append-control' ? `${content}\nappend\n` : content);
      if (operation === 'publish') {
        assert.equal(readFileSync(published, 'utf8'), content);
        assert.equal(result.ino, identity.ino);
      }
    }
    const allowed = new Set(['leaf', 'retained', ...(operation === 'publish' ? ['.published-race'] : [])]);
    assert.equal(
      readdirSync(root).every((entry) => allowed.has(entry)),
      true,
      'no replacement temporary residue',
    );
    assert.deepEqual(descriptors(), before, 'native descriptors close on every success/rejection');
    console.log(`RESULT ${JSON.stringify({ operation, kind, repeated: rejected ? 32 : 1, descriptors: before.length })}`);
  } finally {
    if (peer !== null) closeSync(peer);
    if (socket !== null) await new Promise((resolve, reject) => socket.close((error) => (error ? reject(error) : resolve())));
  }
}

async function historyCase() {
  const call = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
  const nativeSessionId = 'session-1';
  let source;
  let replaced;
  if (operation === 'claude') {
    const { ClaudeCodeNativeHistorySource } = await import('../../apps/core/dist/adapters/claude-code/claude-code-native-history-source.js');
    const projects = join(root, 'projects');
    mkdirSync(projects);
    replaced = join(projects, 'session.jsonl');
    const message = {
      type: 'user',
      sessionId: nativeSessionId,
      uuid: 'user-1',
      promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c',
      message: { content: 'exact synthetic prompt' },
    };
    writeFileSync(replaced, `${JSON.stringify(message)}\n`);
    source = new ClaudeCodeNativeHistorySource(projects);
    const sessions = await source.listSessions(call);
    assert.equal(sessions[0].nativeSessionId, nativeSessionId);
  } else {
    const { ClineNativeHistorySource } = await import('../../apps/core/dist/adapters/cline/cline-native-history-source.js');
    const sessions = join(root, 'sessions');
    const directory = join(sessions, nativeSessionId);
    mkdirSync(directory, { recursive: true });
    const manifest = join(directory, `${nativeSessionId}.json`);
    const messages = join(directory, `${nativeSessionId}.messages.json`);
    writeFileSync(manifest, JSON.stringify({ session_id: nativeSessionId, messages_path: messages }));
    writeFileSync(
      messages,
      JSON.stringify({
        sessionId: nativeSessionId,
        messages: [{ id: 'user-1', role: 'user', content: [{ type: 'text', text: 'exact synthetic prompt' }], ts: 1_000 }],
      }),
    );
    source = new ClineNativeHistorySource({ sessionsDir: sessions });
    replaced = operation === 'cline-manifest' ? manifest : messages;
  }
  assert.equal((await source.read({ ...call, nativeSessionId })).turns[0].text, 'exact synthetic prompt');
  if (kind !== 'regular') {
    renameSync(replaced, `${replaced}.retained`);
    execFileSync('mkfifo', ['-m', '600', replaced]);
  }
  const before = descriptors();
  process.stdout.write('ENTER\n');
  if (kind === 'regular') assert.equal((await source.read({ ...call, nativeSessionId })).turns[0].text, 'exact synthetic prompt');
  else {
    if (kind === 'cancelled') call.signal = AbortSignal.abort();
    if (kind === 'expired') call.deadlineAtMs = Date.now() - 1;
    await assert.rejects(source.read({ ...call, nativeSessionId }));
    assert.equal(lstatSync(replaced).isFIFO(), true);
    assert.ok(readFileSync(`${replaced}.retained`).length > 0);
  }
  assert.deepEqual(descriptors(), before);
  console.log(`RESULT ${JSON.stringify({ operation, kind, realBuiltHistoryOwner: true })}`);
}

if (input.history) await historyCase();
else await nativeCase();
