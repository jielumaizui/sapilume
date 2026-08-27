import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  archiveTools,
  extractNodeSelection,
  extractTarSelection,
  tarEntries,
  tarEntriesFromListings,
  validatedNodeArchive,
} from './node-toolchain-archive.mjs';

function fail(detail) {
  throw new Error(detail);
}

function zipFixture(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const content = Buffer.from(entry.content ?? '', 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, content);

    const directory = entry.name.endsWith('/');
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE((3 << 8) | 20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0, 8);
    record.writeUInt16LE(0, 10);
    record.writeUInt32LE(content.length, 20);
    record.writeUInt32LE(content.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(entry.externalAttributes ?? (directory ? 0x41ed0000 : 0x81a40000), 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset += local.length + name.length + content.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

test('inspects and extracts a bounded offline tar selection', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-toolchain-archive-'));
  try {
    const source = join(root, 'source');
    const destination = join(root, 'destination');
    const archive = join(root, 'fixture.tgz');
    mkdirSync(join(source, 'package', 'bin'), { recursive: true, mode: 0o700 });
    mkdirSync(destination, { mode: 0o700 });
    writeFileSync(join(source, 'package', 'bin', 'pnpm.cjs'), 'offline fixture', { mode: 0o600 });
    // The fixture is packed by the same platform-owned archiver the production
    // extraction contract resolves (tar.exe on Windows, /usr/bin/tar elsewhere).
    const created = spawnSync(archiveTools().tar, ['-czf', archive, '-C', source, 'package'], { encoding: 'utf8' });
    assert.equal(created.status, 0, created.stderr);

    const entries = tarEntries(archive, 'z', fail);
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ['package/', 'package/bin/', 'package/bin/pnpm.cjs'],
    );
    extractTarSelection(archive, 'z', ['package/bin/pnpm.cjs'], destination, fail);
    assert.equal(readFileSync(join(destination, 'package', 'bin', 'pnpm.cjs'), 'utf8'), 'offline fixture');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parses Windows tar CRLF listings without changing archive identities', () => {
  const entries = tarEntriesFromListings(
    'package/\r\npackage/bin/\r\npackage/bin/pnpm.cjs\r\n',
    'drwxr-xr-x  0 owner group 0 Jan 01 00:00 package/\r\n' +
      'drwxr-xr-x  0 owner group 0 Jan 01 00:00 package/bin/\r\n' +
      '-rw-r--r--  0 owner group 7 Jan 01 00:00 package/bin/pnpm.cjs\r\n',
    fail,
  );

  assert.deepEqual(entries, [
    { name: 'package/', type: 'd', linkTarget: null },
    { name: 'package/bin/', type: 'd', linkTarget: null },
    { name: 'package/bin/pnpm.cjs', type: '-', linkTarget: null },
  ]);
});

test('validates and extracts only the Windows node executable from a no-link ZIP', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-toolchain-zip-'));
  try {
    const archivePath = join(root, 'node-v24.19.0-win-x64.zip');
    const destination = join(root, 'destination');
    const archiveRoot = 'node-v24.19.0-win-x64';
    writeFileSync(
      archivePath,
      zipFixture([
        { name: `${archiveRoot}/` },
        { name: `${archiveRoot}/node.exe`, content: 'windows node fixture' },
        { name: `${archiveRoot}/README.md`, content: 'not published' },
      ]),
      { mode: 0o600 },
    );
    mkdirSync(destination, { mode: 0o700 });

    const validated = validatedNodeArchive(
      archivePath,
      {
        name: 'node-v24.19.0-win-x64.zip',
        sha256: 'a'.repeat(64),
      },
      fail,
    );
    assert.equal(validated.archiveType, 'zip');
    extractNodeSelection(archivePath, validated, [`${archiveRoot}/node.exe`], destination, fail);
    assert.equal(readFileSync(join(destination, archiveRoot, 'node.exe'), 'utf8'), 'windows node fixture');
    assert.throws(
      () => extractNodeSelection(archivePath, validated, [`${archiveRoot}/README.md`, `${archiveRoot}/README.md`], destination, fail),
      /zip extraction could not create selected entry/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a Windows ZIP entry marked as a Unix symbolic link', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-toolchain-zip-link-'));
  try {
    const archivePath = join(root, 'node-v24.19.0-win-x64.zip');
    const archiveRoot = 'node-v24.19.0-win-x64';
    writeFileSync(
      archivePath,
      zipFixture([{ name: `${archiveRoot}/` }, { name: `${archiveRoot}/node.exe`, content: '../foreign-node', externalAttributes: 0xa1ff0000 }]),
      { mode: 0o600 },
    );
    assert.throws(
      () =>
        validatedNodeArchive(
          archivePath,
          {
            name: 'node-v24.19.0-win-x64.zip',
            sha256: 'a'.repeat(64),
          },
          fail,
        ),
      /non-regular or link entry/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
