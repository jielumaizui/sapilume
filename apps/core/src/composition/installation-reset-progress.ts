import { join } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
  replaceUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import { z } from 'zod';
import { HERMES_NATIVE_UUID } from '../adapters/hermes/hermes-cli.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { fsyncDirectory } from './fs-target-discipline.js';

const Index = z.number().int().nonnegative();
const NativeLocalUnlink = z
  .object({
    kind: z.literal('DARWIN_APFS_UNLINK_V1'),
    path: z
      .string()
      .min(1)
      .max(32 * 1024),
    parentDev: z.string().regex(/^\d+$/),
    parentIno: z.string().regex(/^[1-9]\d*$/),
    fileDev: z.string().regex(/^\d+$/),
    fileIno: z.string().regex(/^[1-9]\d*$/),
  })
  .strict();
const ProgressSchema = z
  .object({
    schema: z.literal('INSTALLATION_RESET_PROGRESS_V1'),
    planDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    publishedRoot: z.object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) }).strict(),
    forwardOnly: z.boolean(),
    effectsRemoved: Index,
    serviceRemoved: z.boolean(),
    credentialsRemoved: Index,
    pending: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('EFFECT'), index: Index, retirement: NativeLocalUnlink.optional() }).strict(),
        z
          .object({ kind: z.enum(['HERMES_DISABLE', 'CODEX_RETIRE', 'OPENCLAW_RETIRE']), index: Index, operationKey: z.string().regex(HERMES_NATIVE_UUID) })
          .strict(),
        z.object({ kind: z.literal('EFFECT_SETTLED'), index: Index }).strict(),
        z.object({ kind: z.literal('SERVICE') }).strict(),
        z.object({ kind: z.literal('CREDENTIAL'), index: Index }).strict(),
      ])
      .nullable(),
    complete: z.boolean(),
  })
  .strict();

export type InstallationResetProgressValue = z.infer<typeof ProgressSchema>;
type PendingResetMutation = InstallationResetProgressValue['pending'];
export type KeyedRetirementIntent = Extract<PendingResetMutation, { operationKey: string }>;
export function isKeyedRetirementIntent(pending: PendingResetMutation): pending is KeyedRetirementIntent {
  return pending !== null && 'operationKey' in pending;
}

const invalid = (detail: string): Error => new Error(`INSTALLATION_RESET_PROGRESS_INVALID: ${detail}`);

/** The reset owner's bounded, non-secret intent/result record. No runtime or install consumer. */
export class InstallationResetProgress {
  private bytes: string;
  private readonly path: string;

  constructor(
    private readonly directory: string,
    private current: InstallationResetProgressValue,
    private readonly effectCount: number,
    private readonly credentialCount: number,
    create: boolean,
  ) {
    this.path = join(directory, 'reset-progress.json');
    this.validate(current);
    this.bytes = canonicalJsonScj1(current, invalid);
    if (create) {
      if (!createUtf8RegularFileIfMissingOrExact(this.path, this.bytes)) throw invalid('progress already exists before execution');
      fsyncDirectory(directory);
    } else if (readUtf8RegularFileNoFollow(this.path, 16 * 1024).content !== this.bytes) throw invalid('progress changed while opening');
  }

  static read(directory: string, planDigest: string, effectCount: number, credentialCount: number): InstallationResetProgress {
    const bytes = readUtf8RegularFileNoFollow(join(directory, 'reset-progress.json'), 16 * 1024).content;
    const value = ProgressSchema.parse(parseCanonicalJsonScj1(Buffer.from(bytes), invalid, { maximumBytes: 16 * 1024 }));
    if (value.planDigest !== planDigest) throw invalid('progress belongs to another plan');
    return new InstallationResetProgress(directory, value, effectCount, credentialCount, false);
  }

  get value(): Readonly<InstallationResetProgressValue> {
    return this.current;
  }

  private validate(value: InstallationResetProgressValue): void {
    ProgressSchema.parse(value);
    if (value.effectsRemoved > this.effectCount || value.credentialsRemoved > this.credentialCount) throw invalid('completed denominator exceeds plan');
    if (
      (value.pending?.kind === 'EFFECT' || value.pending?.kind === 'EFFECT_SETTLED' || isKeyedRetirementIntent(value.pending)) &&
      (value.pending.index !== value.effectsRemoved || value.pending.index >= this.effectCount || !value.forwardOnly)
    )
      throw invalid('effect intent differs from next authorized target');
    if (value.pending?.kind === 'SERVICE' && (value.effectsRemoved !== this.effectCount || value.serviceRemoved))
      throw invalid('service intent is out of order');
    if (
      value.pending?.kind === 'CREDENTIAL' &&
      (value.pending.index !== value.credentialsRemoved || value.pending.index >= this.credentialCount || !value.serviceRemoved || !value.forwardOnly)
    )
      throw invalid('credential intent differs from next authorized target');
    if (value.credentialsRemoved > 0 && (!value.forwardOnly || !value.serviceRemoved)) throw invalid('credential result precedes its boundary');
    if (value.serviceRemoved && value.effectsRemoved !== this.effectCount) throw invalid('service result precedes effects');
    if (
      value.complete &&
      (value.pending !== null || !value.serviceRemoved || value.effectsRemoved !== this.effectCount || value.credentialsRemoved !== this.credentialCount)
    )
      throw invalid('completion denominator is incomplete');
  }

  write(change: Partial<InstallationResetProgressValue>): void {
    const next = { ...this.current, ...change };
    this.validate(next);
    if (
      (isKeyedRetirementIntent(this.current.pending) &&
        (next.pending === null
          ? next.effectsRemoved !== this.current.effectsRemoved + 1
          : next.pending.kind !== this.current.pending.kind || next.pending.operationKey !== this.current.pending.operationKey)) ||
      (next.pending?.kind === 'EFFECT_SETTLED' &&
        this.current.pending?.kind !== 'EFFECT_SETTLED' &&
        (this.current.pending?.kind !== 'EFFECT' || this.current.pending.retirement !== undefined)) ||
      (this.current.pending?.kind === 'EFFECT_SETTLED' &&
        next.pending?.kind !== 'EFFECT_SETTLED' &&
        (next.pending !== null || next.effectsRemoved !== this.current.effectsRemoved + 1)) ||
      next.planDigest !== this.current.planDigest ||
      canonicalJsonScj1(next.publishedRoot) !== canonicalJsonScj1(this.current.publishedRoot) ||
      (this.current.forwardOnly && !next.forwardOnly) ||
      next.effectsRemoved < this.current.effectsRemoved ||
      next.credentialsRemoved < this.current.credentialsRemoved ||
      (this.current.serviceRemoved && !next.serviceRemoved) ||
      (this.current.complete && !next.complete)
    )
      throw invalid('progress cannot change identity or move backwards');
    const bytes = canonicalJsonScj1(next, invalid);
    // The native replace can report a durability failure after publication.
    // Once an irreversible intent is attempted, never choose rollback from
    // this process's stale view of the record.
    if (next.forwardOnly) this.current = next;
    replaceUtf8RegularFileIfExact(this.path, this.bytes, bytes);
    // Publication may have happened even if the parent fsync fails. Retain the
    // conservative state in memory before reporting that uncertain durability.
    this.current = next;
    this.bytes = bytes;
    fsyncDirectory(this.directory);
    if (readUtf8RegularFileNoFollow(this.path, 16 * 1024).content !== bytes) throw invalid('progress readback differs');
  }

  removeBeforeBoundary(): void {
    if (this.current.forwardOnly) throw invalid('cannot remove irreversible progress');
    removeUtf8RegularFileIfExact(this.path, this.bytes);
    fsyncDirectory(this.directory);
  }
}
