import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

/**
 * The E2E credential broker channel. Windows hosts without usable AF_UNIX
 * (libuv answers EACCES on plain .sock paths there) cannot host a unix
 * socket; a unique named pipe is the same point-to-point local channel. The
 * broker and every client only ever see this string, so the platform form
 * stays inside the test harness.
 */
export function credentialSocketPathFor(root: string): string {
  return process.platform === 'win32' ? `\\\\.\\pipe\\sapilume-e2e-credential-${randomUUID()}` : join(root, 'credential.sock');
}
