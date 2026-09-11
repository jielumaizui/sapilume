import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const coreRoot = join(repoRoot, 'apps', 'core');
const output = join(coreRoot, 'dist', 'stable-launcher.cjs');
const temporary = `${output}.${randomUUID()}.tmp`;
const requireFromCore = createRequire(join(coreRoot, 'package.json'));
const { build } = requireFromCore('esbuild');

mkdirSync(dirname(output), { recursive: true });
let buildFailed = false;
let buildError;
try {
  await build({
    entryPoints: [join(coreRoot, 'src', 'composition', 'stable-launcher-main.ts')],
    outfile: temporary,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    packages: 'bundle',
    sourcemap: false,
    minify: true,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'silent',
  });
  chmodSync(temporary, 0o600);
  const bytes = readFileSync(temporary);
  if (bytes.length < 1 || bytes.length > 192 * 1024) throw new Error('stable launcher artifact exceeds its fixed byte budget');
  renameSync(temporary, output);
  process.stdout.write(
    `${JSON.stringify({
      schema: 'STABLE_LAUNCHER_BUILD_RECEIPT_V1',
      bytes: statSync(output).size,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })}\n`,
  );
} catch (error) {
  buildFailed = true;
  buildError = error;
  throw error;
} finally {
  try {
    rmSync(temporary, { force: true });
  } catch (error) {
    if (process.platform === 'win32' && buildFailed) throw new AggregateError([buildError, error], 'stable launcher build and temporary file cleanup failed');
    throw error;
  }
}
