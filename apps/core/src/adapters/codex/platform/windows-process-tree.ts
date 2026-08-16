import { execFile } from 'node:child_process';

const WINDOWS_PID_MAX = 0xffff_ffff;

/** Exact Windows process-tree termination primitive; callers own grace timing. */
export function terminateWindowsProcessTree(pid: number, force: boolean): Promise<void> {
  if (!Number.isInteger(pid) || pid < 2 || pid > WINDOWS_PID_MAX) {
    return Promise.reject(new Error('WINDOWS_PROCESS_TREE_PID_INVALID'));
  }
  return new Promise((resolve, reject) => {
    execFile(
      'taskkill.exe',
      ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])],
      { windowsHide: true },
      (error) => {
        if (error === null) {
          resolve();
          return;
        }
        reject(new Error('WINDOWS_PROCESS_TREE_TERMINATION_FAILED', { cause: error }));
      },
    );
  });
}
