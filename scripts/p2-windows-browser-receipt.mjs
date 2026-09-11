import { createHash } from 'node:crypto';
import { closeSync, constants, createReadStream, fsyncSync, lstatSync, openSync, readdirSync, realpathSync, writeSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { chromium } from '@playwright/test';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';

function fail(message) {
  throw new Error(`P2_WINDOWS_BROWSER_RECEIPT_FAILED: ${message}`);
}

function parseArguments(argv) {
  if (argv.length !== 2 || argv[0] !== '--output') fail('usage: --output <path>');
  return resolve(argv[1]);
}

function containedRelative(root, path) {
  const value = relative(root, path);
  if (value.length === 0 || isAbsolute(value) || value === '..' || value.startsWith(`..${sep}`)) fail('browser artifact escaped its isolated root');
  return value.split(sep).join('/');
}

async function sha256(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

async function inventory(root) {
  const pending = [root];
  const entries = [];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const metadata = lstatSync(path);
      if (metadata.isSymbolicLink()) fail('browser inventory contains a symbolic link');
      if (metadata.isDirectory()) pending.push(path);
      else if (metadata.isFile() && metadata.nlink === 1) {
        entries.push({ path: containedRelative(root, path), bytes: metadata.size, sha256: await sha256(path) });
      } else fail('browser inventory contains a non-regular or multiply linked artifact');
    }
  }
  entries.sort((left, right) => left.path.localeCompare(right.path));
  return entries;
}

function writeExclusive(path, bytes) {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const failures = [];
  try {
    writeSync(descriptor, bytes);
    fsyncSync(descriptor);
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    try {
      closeSync(descriptor);
    } catch (error) {
      if (process.platform === 'win32' && failures.length > 0) throw new AggregateError([...failures, error], 'file operation and handle close failed');
      throw error;
    }
  }
}

try {
  requirePublishedNodeRuntime();
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.SAPILUME_ALLOW_WINDOWS_CI !== '1') {
    fail('requires the supported isolated Windows x64 runner');
  }
  const browserRoot = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (browserRoot === undefined) fail('isolated browser root is unavailable');
  const root = realpathSync.native(browserRoot);
  const executable = realpathSync.native(chromium.executablePath());
  const entries = await inventory(root);
  const executableEntry = containedRelative(root, executable);
  if (!entries.some(({ path }) => path === executableEntry)) fail('Playwright executable is absent from the browser inventory');
  const inventoryBytes = Buffer.from(`${JSON.stringify(entries)}\n`, 'utf8');
  const receipt = Buffer.from(
    `${JSON.stringify({
      schema: 'P2_WINDOWS_BROWSER_RECEIPT_V1',
      browser: 'chromium',
      executable: executableEntry,
      fileCount: entries.length,
      totalBytes: entries.reduce((total, entry) => total + entry.bytes, 0),
      inventorySha256: createHash('sha256').update(inventoryBytes).digest('hex'),
    })}\n`,
    'utf8',
  );
  writeExclusive(parseArguments(process.argv.slice(2)), receipt);
  process.stdout.write(receipt);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
