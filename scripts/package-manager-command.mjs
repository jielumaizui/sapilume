import { realpathSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';

/** npm_execpath denotes either a JavaScript entrypoint or a native pnpm executable. */
export function packageManagerCommand(argumentsList, entrypoint = process.env.npm_execpath, nodeExecutable = process.execPath) {
  if (typeof entrypoint !== 'string' || !isAbsolute(entrypoint)) throw new Error('PNPM_ENTRYPOINT_MISSING');
  const executable = realpathSync(entrypoint);
  const extension = extname(executable).toLowerCase();
  if (['.cmd', '.bat', '.ps1'].includes(extension)) throw new Error('PNPM_ENTRYPOINT_MUST_BE_EXECUTABLE');
  return ['.js', '.cjs', '.mjs'].includes(extension) ? [nodeExecutable, [executable, ...argumentsList]] : [executable, [...argumentsList]];
}
