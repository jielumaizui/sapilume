import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, readUtf8RegularFileNoFollow, removeUtf8RegularFileIfExact } from '@sapilume/agent-connector-bridge/safe-files';
import { isWindowsOfficeSandboxCleanupFailure, isWindowsOfficeSandboxRollbackFailure } from '@sapilume/agent-connector-bridge/secure-native-files';
import { SourceFileParserUnavailable } from './source-evidence-values.js';

export const WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;

export interface WindowsOfficeArtifactSandbox {
  readonly createProfile: (profileName: string, workspacePath: string) => string;
  readonly assertWorkspace: (profileName: string, workspacePath: string) => string;
  readonly deleteProfile: (profileName: string, workspacePath: string) => void;
}

export interface WindowsOfficeArtifactRecord {
  readonly artifactId: string;
  readonly profileName: string;
  readonly workspacePath: string;
  readonly ledgerPath: string;
  readonly state: 'PROFILE_AND_WORKSPACE' | 'LEDGER_ONLY';
}

export interface WindowsOfficeOwnedArtifact extends WindowsOfficeArtifactRecord {
  readonly ledger: string;
  state: 'PROFILE_AND_WORKSPACE' | 'LEDGER_ONLY';
}

export interface WindowsOfficeRuntime {
  readonly root: string;
  readonly nodePath: string;
  readonly entryPath: string;
}

function snapshot(record: WindowsOfficeOwnedArtifact): WindowsOfficeArtifactRecord {
  return {
    artifactId: record.artifactId,
    profileName: record.profileName,
    workspacePath: record.workspacePath,
    ledgerPath: record.ledgerPath,
    state: record.state,
  };
}

function copyStableRegularFile(source: string, destination: string): void {
  const before = lstatSync(source, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new SourceFileParserUnavailable();
  const sourceDigest = createHash('sha256').update(readFileSync(source)).digest('hex');
  copyFileSync(source, destination);
  const after = lstatSync(source, { bigint: true });
  const copied = lstatSync(destination, { bigint: true });
  if (
    !copied.isFile() ||
    copied.isSymbolicLink() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    copied.size !== before.size ||
    createHash('sha256').update(readFileSync(destination)).digest('hex') !== sourceDigest
  ) {
    throw new SourceFileParserUnavailable();
  }
}

export class WindowsOfficeArtifactOwner {
  private static readonly PROFILE_DELETE_ATTEMPTS = 200;
  private static readonly PROFILE_DELETE_RETRY_MS = 25;
  private readonly records = new Map<string, WindowsOfficeOwnedArtifact>();
  private activeRecord: WindowsOfficeOwnedArtifact | null = null;
  private stagingSwept = false;

  constructor(
    private readonly tempDir: string,
    private readonly sandbox: WindowsOfficeArtifactSandbox,
  ) {}

  get active(): WindowsOfficeOwnedArtifact | null {
    return this.activeRecord;
  }

  get clean(): boolean {
    return this.records.size === 0;
  }

  outstanding(): readonly WindowsOfficeArtifactRecord[] {
    return [...this.records.values()].map(snapshot);
  }

  sweepAndRecoverOnce(): void {
    if (this.stagingSwept) return;
    try {
      mkdirSync(this.tempDir, { recursive: true });
      for (const name of readdirSync(this.tempDir)) {
        const match = /^office-profile-([a-f0-9]{12})\.json$/u.exec(name);
        if (match !== null) this.recover(match[1]!);
      }
      const failures = this.retireSync();
      if (failures.length > 0 || !this.clean) throw new SourceFileParserUnavailable(new AggregateError(failures));
      for (const name of readdirSync(this.tempDir)) {
        if (/^(?:in|out|loc)-/.test(name)) rmSync(join(this.tempDir, name), WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS);
        else if (/^slot-\d+$/.test(name)) rmSync(join(this.tempDir, name), WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS);
      }
      this.stagingSwept = true;
    } catch (error) {
      throw error instanceof SourceFileParserUnavailable ? error : new SourceFileParserUnavailable(error);
    }
  }

  prepareRuntime(entryPath: string): WindowsOfficeRuntime {
    if (this.activeRecord !== null) {
      this.assertWorkspace();
      return this.runtimePaths(this.activeRecord.workspacePath);
    }
    const artifactId = randomUUID().replaceAll('-', '').slice(0, 12);
    const profileName = this.profileName(artifactId);
    const ledgerPath = join(this.tempDir, `office-profile-${artifactId}.json`);
    const ledger = `${JSON.stringify({ schema: 'SAPILUME_OFFICE_PROFILE_V1', profileName })}\n`;
    const record: WindowsOfficeOwnedArtifact = {
      artifactId,
      profileName,
      workspacePath: join(this.tempDir, `office-workspace-${artifactId}`),
      ledgerPath,
      ledger,
      state: 'LEDGER_ONLY',
    };
    if (!createUtf8RegularFileIfMissingOrExact(ledgerPath, ledger)) throw new SourceFileParserUnavailable();
    this.records.set(artifactId, record);
    try {
      const workspace = this.sandbox.createProfile(profileName, record.workspacePath);
      record.state = 'PROFILE_AND_WORKSPACE';
      if (workspace !== record.workspacePath) throw new SourceFileParserUnavailable();
      const runtime = this.runtimePaths(workspace);
      mkdirSync(join(workspace, 'runtime'), { recursive: true, mode: 0o700 });
      copyStableRegularFile(process.execPath, runtime.nodePath);
      copyStableRegularFile(entryPath, runtime.entryPath);
      this.activeRecord = record;
      this.assertWorkspace();
      return runtime;
    } catch (failure) {
      if (isWindowsOfficeSandboxRollbackFailure(failure)) {
        record.state = 'PROFILE_AND_WORKSPACE';
        throw new SourceFileParserUnavailable(failure);
      }
      const cleanupFailures = this.retireRecordSync(record);
      if (cleanupFailures.length > 0) {
        throw new SourceFileParserUnavailable(new AggregateError([failure, ...cleanupFailures], 'Office worker runtime rollback failed'));
      }
      throw failure instanceof SourceFileParserUnavailable ? failure : new SourceFileParserUnavailable(failure);
    }
  }

  assertWorkspace(): void {
    if (this.activeRecord === null) return;
    if (this.sandbox.assertWorkspace(this.activeRecord.profileName, this.activeRecord.workspacePath) !== this.activeRecord.workspacePath) {
      throw new SourceFileParserUnavailable();
    }
  }

  retireActiveSync(): unknown[] {
    return this.activeRecord === null ? [] : this.retireRecordSync(this.activeRecord);
  }

  retireSync(): unknown[] {
    const failures: unknown[] = [];
    for (const record of [...this.records.values()]) failures.push(...this.retireRecordSync(record));
    return failures;
  }

  async retire(): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const record of [...this.records.values()]) {
      if (record.state === 'PROFILE_AND_WORKSPACE') {
        try {
          await this.deleteProfileEventually(record);
          record.state = 'LEDGER_ONLY';
          if (this.activeRecord === record) this.activeRecord = null;
        } catch (error) {
          failures.push(error);
          continue;
        }
      }
      try {
        removeUtf8RegularFileIfExact(record.ledgerPath, record.ledger);
        this.records.delete(record.artifactId);
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  private recover(artifactId: string): void {
    if (this.records.has(artifactId)) return;
    const profileName = this.profileName(artifactId);
    const ledgerPath = join(this.tempDir, `office-profile-${artifactId}.json`);
    const ledger = `${JSON.stringify({ schema: 'SAPILUME_OFFICE_PROFILE_V1', profileName })}\n`;
    const record: WindowsOfficeOwnedArtifact = {
      artifactId,
      profileName,
      workspacePath: join(this.tempDir, `office-workspace-${artifactId}`),
      ledgerPath,
      ledger,
      state: 'PROFILE_AND_WORKSPACE',
    };
    this.records.set(artifactId, record);
    if (readUtf8RegularFileNoFollow(ledgerPath, Buffer.byteLength(ledger)).content !== ledger) throw new SourceFileParserUnavailable();
  }

  private profileName(artifactId: string): string {
    const rootIdentity = createHash('sha256').update(resolve(this.tempDir).toLowerCase()).digest('hex').slice(0, 16);
    return `Sapilume.OfficeParser.${rootIdentity}.${artifactId}.1`;
  }

  private runtimePaths(root: string): WindowsOfficeRuntime {
    return { root, nodePath: join(root, 'runtime', 'node.exe'), entryPath: join(root, 'runtime', 'office-worker.mjs') };
  }

  private retireRecordSync(record: WindowsOfficeOwnedArtifact): unknown[] {
    const failures: unknown[] = [];
    if (record.state === 'PROFILE_AND_WORKSPACE') {
      try {
        this.sandbox.deleteProfile(record.profileName, record.workspacePath);
        record.state = 'LEDGER_ONLY';
        if (this.activeRecord === record) this.activeRecord = null;
      } catch (error) {
        failures.push(error);
        return failures;
      }
    }
    try {
      removeUtf8RegularFileIfExact(record.ledgerPath, record.ledger);
      this.records.delete(record.artifactId);
    } catch (error) {
      failures.push(error);
    }
    return failures;
  }

  private async deleteProfileEventually(record: WindowsOfficeOwnedArtifact): Promise<void> {
    for (let attempt = 1; attempt <= WindowsOfficeArtifactOwner.PROFILE_DELETE_ATTEMPTS; attempt += 1) {
      try {
        this.sandbox.deleteProfile(record.profileName, record.workspacePath);
        return;
      } catch (error) {
        if (!isWindowsOfficeSandboxCleanupFailure(error) || attempt === WindowsOfficeArtifactOwner.PROFILE_DELETE_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, WindowsOfficeArtifactOwner.PROFILE_DELETE_RETRY_MS));
      }
    }
  }
}
