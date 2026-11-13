export type InstallationResetErrorCode =
  | 'INSTALLATION_RESET_TARGET_REFUSED'
  | 'INSTALLATION_RESET_TARGET_BUSY'
  | 'INSTALLATION_RESET_PLAN_STALE'
  | 'INSTALLATION_RESET_EXECUTION_FAILED'
  | 'INSTALLATION_RESET_CLEANUP_INCOMPLETE';

export class InstallationResetRefused extends Error {
  constructor(
    readonly code: InstallationResetErrorCode,
    detail: string,
    cause?: unknown,
  ) {
    super(`installation reset refused: ${detail}`, cause === undefined ? undefined : { cause });
    this.name = 'InstallationResetRefused';
  }
}
