import { accessSync, closeSync, constants, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

function executableFile(path: string): string | null {
  try {
    const canonical = realpathSync(path);
    if (!statSync(canonical).isFile()) return null;
    accessSync(canonical, constants.X_OK);
    return canonical;
  } catch {
    return null;
  }
}

function onPath(command: string, environment: NodeJS.ProcessEnv): string | null {
  for (const directory of (environment['PATH'] ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = executableFile(join(directory, command));
    if (candidate !== null) return candidate;
  }
  return null;
}

function nativeHost(path: string): string | null {
  const executable = executableFile(path);
  if (executable === null) return null;
  const descriptor = openSync(executable, 'r');
  try {
    const header = Buffer.alloc(4);
    if (readSync(descriptor, header, 0, 4, 0) !== 4) return null;
    // Thin and universal Mach-O executables; never grant a script-wrapper identity.
    return ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(header.toString('hex'))
      ? executable
      : null;
  } finally {
    closeSync(descriptor);
  }
}

/** Resolve Cline's actual macOS plugin host using its public npm launcher's resolution order. */
export function clineMacosNativeHost(environment: NodeJS.ProcessEnv = process.env): string | null {
  const executable = onPath('cline', environment);
  if (executable === null) return null;
  const direct = nativeHost(executable);
  if (direct !== null) return direct;
  const bin = dirname(executable);
  try {
    const manifest = JSON.parse(readFileSync(join(bin, '..', 'package.json'), 'utf8')) as { name?: unknown; bin?: { cline?: unknown } };
    if (manifest.name !== 'cline' || typeof manifest.bin?.cline !== 'string' || realpathSync(resolve(bin, '..', manifest.bin.cline)) !== executable) {
      return null;
    }
  } catch {
    return null;
  }
  const override = environment['CLINE_BIN_PATH'];
  if (override) {
    const target = override.includes('/') ? resolve(override) : onPath(override, environment);
    return target === null ? null : nativeHost(target);
  }
  const cached = join(bin, '.cline');
  if (existsSync(cached)) return nativeHost(cached);
  // The official npm wrapper walks ancestors for its platform package when postinstall has not cached it.
  for (let directory = bin; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', '@cline', `cli-darwin-${process.arch}`, 'bin', 'cline');
    if (existsSync(candidate)) return nativeHost(candidate);
    if (dirname(directory) === directory) return null;
  }
}
