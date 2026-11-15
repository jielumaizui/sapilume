import { createHmac, type KeyObject } from 'node:crypto';

import type { PortableCognitionOriginFact } from '../modules/cognition/portable-export-contract.js';
import type { PortableDeletionGeneration, PortableDeletionTombstone } from '../modules/data-lifecycle/portable-export-contract.js';
import type { PortableSourceOriginFact } from '../modules/source-evidence/portable-export-contract.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { baselinePortableArchiveCryptoPolicy, type PortableArchiveCryptoPolicy } from './portable-archive-format.js';

const MAX_ORIGIN_FACTS = 65_536;
const MAX_ORIGIN_FACT_BYTES = 64 * 1024 * 1024;
const MAX_ORIGIN_PREIMAGE_BYTES = 16 * 1024;
const ORIGIN_DOMAIN = Buffer.from('sapilume-origin-alias/v1\0', 'ascii');
const OWNER_ORDINAL = { 'user-control': 0, 'data-lifecycle': 1, 'source-evidence': 2, cognition: 3 } as const;

export class PortableExportOriginError extends Error {
  constructor(readonly code: 'ORIGIN_FACT_LIMIT' | 'ORIGIN_INPUT_MISMATCH' | 'NONPORTABLE_DELETION_TARGET') {
    super(code);
    this.name = 'PortableExportOriginError';
  }
}

export interface PortableOriginDescriptor {
  readonly originAlias: string;
  readonly originClass: 'AGENT' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | 'CAPABILITY_OUTPUT' | 'COGNITION_DERIVATION';
  readonly sourceKind: 'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | 'CAPABILITY_OUTPUT' | null;
  readonly agentType: string | null;
  readonly surface: string | null;
  readonly readerVersion: number | null;
  readonly captureOrigin: 'LIVE' | 'HISTORY_BACKFILL' | 'MIXED' | null;
  readonly fidelity: 'LIVE_CAPTURE' | 'UNMAPPED_CURRENT_SCHEMA' | 'CANONICAL' | 'ACCEPTED_METADATA_ONLY';
}

/** Raw provenance can cross Module boundaries only in this bounded coordinator input. */
export type PortableExportOriginFact =
  | { readonly ownerId: 'user-control'; readonly key: string; readonly kind: 'USER'; readonly userId: string }
  | {
      readonly ownerId: 'user-control';
      readonly key: string;
      readonly kind: 'AGENT_REGISTRATION';
      readonly agentRegistrationId: string;
      readonly agentType: string;
    }
  | {
      readonly ownerId: 'data-lifecycle';
      readonly key: string;
      readonly kind: 'DELETION_GENERATION';
      readonly generation: PortableDeletionGeneration;
    }
  | {
      readonly ownerId: 'data-lifecycle';
      readonly key: string;
      readonly kind: 'DELETION_TOMBSTONE';
      readonly tombstone: PortableDeletionTombstone;
    }
  | {
      readonly ownerId: 'source-evidence';
      readonly key: string;
      readonly kind: 'SOURCE';
      readonly source: PortableSourceOriginFact;
    }
  | {
      readonly ownerId: 'cognition';
      readonly key: string;
      readonly kind: 'COGNITION';
      readonly cognition: PortableCognitionOriginFact;
    };

export interface PortableExportOrigins {
  sourceAlias(sourceId: string): string;
  cognitionAlias(kind: 'REVISION' | 'RELATION' | 'TOPIC', primaryId: string): string | null;
  descriptors(): Iterable<PortableOriginDescriptor>;
}

function fail(code: PortableExportOriginError['code']): never {
  throw new PortableExportOriginError(code);
}

function validText(value: string, maximum = 4 * 1024): boolean {
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes >= 1 && bytes <= maximum;
}

function validNonnegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function lengthPrefixed(parts: readonly Buffer[]): Buffer {
  let length = ORIGIN_DOMAIN.length;
  for (const part of parts) {
    if (part.length > 0xffffffff) fail('ORIGIN_INPUT_MISMATCH');
    length += 4 + part.length;
    if (!Number.isSafeInteger(length) || length > MAX_ORIGIN_PREIMAGE_BYTES) fail('ORIGIN_INPUT_MISMATCH');
  }
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  ORIGIN_DOMAIN.copy(bytes, offset);
  offset += ORIGIN_DOMAIN.length;
  for (const part of parts) {
    bytes.writeUInt32BE(part.length, offset);
    offset += 4;
    part.copy(bytes, offset);
    offset += part.length;
  }
  return bytes;
}

function scj1(value: unknown): Buffer {
  try {
    return Buffer.from(canonicalJsonScj1(value), 'utf8');
  } catch {
    return fail('ORIGIN_INPUT_MISMATCH');
  }
}

function descriptorWithoutAlias(descriptor: Omit<PortableOriginDescriptor, 'originAlias'>): Record<string, unknown> {
  return {
    agentType: descriptor.agentType,
    captureOrigin: descriptor.captureOrigin,
    fidelity: descriptor.fidelity,
    originClass: descriptor.originClass,
    readerVersion: descriptor.readerVersion,
    sourceKind: descriptor.sourceKind,
    surface: descriptor.surface,
  };
}

function aliasFor(key: Buffer | KeyObject, preimage: Buffer): string {
  try {
    return createHmac('sha256', key).update(preimage).digest('base64url');
  } finally {
    preimage.fill(0);
  }
}

function measuredScj1(value: unknown): number {
  try {
    return Buffer.byteLength(canonicalJsonScj1(value), 'utf8') + 4;
  } catch {
    return fail('ORIGIN_INPUT_MISMATCH');
  }
}

function factForMeasurement(fact: PortableExportOriginFact): Record<string, unknown> {
  switch (fact.kind) {
    case 'USER':
      return { userId: fact.userId };
    case 'AGENT_REGISTRATION':
      return { agentRegistrationId: fact.agentRegistrationId, agentType: fact.agentType };
    case 'DELETION_GENERATION':
      return { ...fact.generation };
    case 'DELETION_TOMBSTONE':
      return { ...fact.tombstone };
    case 'SOURCE':
      return { ...fact.source, stableOriginKey: fact.source.stableOriginKey.toString('base64url') };
    case 'COGNITION':
      return { ...fact.cognition };
  }
}

function assertOrdered(previous: PortableExportOriginFact | null, current: PortableExportOriginFact): void {
  if (!validText(current.key)) fail('ORIGIN_INPUT_MISMATCH');
  if (previous === null) return;
  const ownerDelta = OWNER_ORDINAL[current.ownerId] - OWNER_ORDINAL[previous.ownerId];
  if (ownerDelta < 0 || (ownerDelta === 0 && Buffer.compare(Buffer.from(current.key), Buffer.from(previous.key)) <= 0)) {
    fail('ORIGIN_INPUT_MISMATCH');
  }
}

/**
 * Joins only bounded facts already collected by the four owner codecs. This
 * coordinator holds no Module read port, so it cannot become a fifth owner.
 */
export function freezePortableExportOrigins(input: {
  readonly originAliasKey: Buffer;
  readonly facts: Iterable<PortableExportOriginFact>;
  readonly cryptoPolicy?: PortableArchiveCryptoPolicy | undefined;
}): PortableExportOrigins {
  if (!Buffer.isBuffer(input.originAliasKey) || input.originAliasKey.length !== 32) fail('ORIGIN_INPUT_MISMATCH');
  const originAliasKey = (input.cryptoPolicy ?? baselinePortableArchiveCryptoPolicy).protectBorrowedKey(input.originAliasKey);
  let factCount = 0;
  let factBytes = 0;
  let descriptorCount = 0;
  let descriptorBytes = 0;
  let previous: PortableExportOriginFact | null = null;
  const accountFact = (fact: PortableExportOriginFact): void => {
    const bytes = measuredScj1({
      fact: factForMeasurement(fact),
      key: fact.key,
      ownerId: fact.ownerId,
      schema: 'PORTABLE_ORIGIN_FACT_V1',
    });
    if (factCount + 1 > MAX_ORIGIN_FACTS || factBytes + bytes > MAX_ORIGIN_FACT_BYTES) fail('ORIGIN_FACT_LIMIT');
    factCount += 1;
    factBytes += bytes;
  };

  const agentTypes = new Map<string, string>();
  let userId: string | null = null;
  const dataGenerations: PortableDeletionGeneration[] = [];
  const dataTombstones: PortableDeletionTombstone[] = [];
  const sourceFacts: PortableSourceOriginFact[] = [];
  const cognitionFacts: PortableCognitionOriginFact[] = [];
  for (const fact of input.facts) {
    assertOrdered(previous, fact);
    accountFact(fact);
    previous = fact;
    switch (fact.kind) {
      case 'USER':
        if (fact.ownerId !== 'user-control' || !validText(fact.userId) || userId !== null) fail('ORIGIN_INPUT_MISMATCH');
        userId = fact.userId;
        break;
      case 'AGENT_REGISTRATION':
        if (
          fact.ownerId !== 'user-control' ||
          !validText(fact.agentRegistrationId) ||
          !validText(fact.agentType, 128) ||
          agentTypes.has(fact.agentRegistrationId)
        )
          fail('ORIGIN_INPUT_MISMATCH');
        agentTypes.set(fact.agentRegistrationId, fact.agentType);
        break;
      case 'DELETION_GENERATION':
        if (fact.ownerId !== 'data-lifecycle') fail('ORIGIN_INPUT_MISMATCH');
        dataGenerations.push(fact.generation);
        break;
      case 'DELETION_TOMBSTONE':
        if (fact.ownerId !== 'data-lifecycle') fail('ORIGIN_INPUT_MISMATCH');
        dataTombstones.push(fact.tombstone);
        break;
      case 'SOURCE':
        if (fact.ownerId !== 'source-evidence') fail('ORIGIN_INPUT_MISMATCH');
        sourceFacts.push(fact.source);
        break;
      case 'COGNITION':
        if (fact.ownerId !== 'cognition') fail('ORIGIN_INPUT_MISMATCH');
        cognitionFacts.push(fact.cognition);
        break;
    }
  }

  const sourceAliases = new Map<string, string>();
  const sourceGenerations = new Map<string, number>();
  const descriptorsByAlias = new Map<string, PortableOriginDescriptor>();
  const addAlias = (lookup: Map<string, string>, lookupKey: string, descriptor: Omit<PortableOriginDescriptor, 'originAlias'>, preimage: Buffer): void => {
    if (lookup.has(lookupKey)) fail('ORIGIN_INPUT_MISMATCH');
    const originAlias = aliasFor(originAliasKey, preimage);
    const publicDescriptor = Object.freeze({ originAlias, ...descriptor });
    const existing = descriptorsByAlias.get(originAlias);
    if (existing !== undefined) {
      if (canonicalJsonScj1(existing) !== canonicalJsonScj1(publicDescriptor)) fail('ORIGIN_INPUT_MISMATCH');
    } else {
      const bytes = measuredScj1(publicDescriptor) + Buffer.byteLength(originAlias, 'utf8') + 4;
      if (descriptorCount + 1 > MAX_ORIGIN_FACTS || descriptorBytes + bytes > MAX_ORIGIN_FACT_BYTES) fail('ORIGIN_FACT_LIMIT');
      descriptorCount += 1;
      descriptorBytes += bytes;
      descriptorsByAlias.set(originAlias, publicDescriptor);
    }
    lookup.set(lookupKey, originAlias);
  };

  for (const fact of sourceFacts) {
    if (
      !validText(fact.sourceId) ||
      !validText(fact.userId) ||
      fact.stableOriginKey.length === 0 ||
      fact.stableOriginKey.length > MAX_ORIGIN_PREIMAGE_BYTES ||
      !validNonnegative(fact.sourceGeneration) ||
      fact.sourceGeneration < 1 ||
      !validNonnegative(fact.revisionCount) ||
      !validNonnegative(fact.acceptedLiveTurnCount) ||
      !validNonnegative(fact.acceptedHistoryTurnCount) ||
      fact.acceptedIdentityMismatchCount !== 0 ||
      !validNonnegative(fact.liveRevisionCount) ||
      !validNonnegative(fact.historyBackfillRevisionCount) ||
      !validNonnegative(fact.evidenceCount) ||
      !validNonnegative(fact.matchingOriginAgentEvidenceCount) ||
      !validNonnegative(fact.nonNullEvidenceAgentCount) ||
      !validNonnegative(fact.matchingHistoryStreamCount) ||
      sourceGenerations.has(fact.sourceId)
    )
      fail('ORIGIN_INPUT_MISMATCH');
    sourceGenerations.set(fact.sourceId, fact.sourceGeneration);
    const portable = fact.portableOrigin ?? null;
    if (portable !== null) {
      const descriptor: Omit<PortableOriginDescriptor, 'originAlias'> = {
        originClass: portable.originClass,
        sourceKind: portable.sourceKind,
        agentType: portable.agentType,
        surface: portable.surface,
        readerVersion: portable.readerVersion,
        captureOrigin: portable.captureOrigin,
        fidelity: portable.fidelity,
      };
      if (
        !/^[A-Za-z0-9_-]{43}$/u.test(portable.previousOriginAlias) ||
        portable.sourceKind !== fact.sourceKind ||
        fact.originAgentRegistrationId !== null ||
        fact.connectorInstallationId !== null ||
        fact.nativeSessionId !== null ||
        fact.liveRevisionCount !== 0 ||
        fact.historyBackfillRevisionCount !== 0 ||
        fact.nonNullEvidenceAgentCount !== 0 ||
        fact.matchingOriginAgentEvidenceCount !== 0 ||
        fact.matchingHistoryStreamCount !== 0 ||
        fact.matchingHistorySurface !== null ||
        fact.matchingHistoryReaderVersion !== null
      ) {
        fail('ORIGIN_INPUT_MISMATCH');
      }
      if (portable.originClass === 'AGENT') {
        if (
          portable.sourceKind !== 'AGENT_CONVERSATION' ||
          !validText(portable.agentType ?? '', 128) ||
          portable.captureOrigin === null ||
          (portable.fidelity === 'ACCEPTED_METADATA_ONLY'
            ? fact.revisionCount !== 0 ||
              fact.evidenceCount !== 0 ||
              (portable.surface === null) !== (portable.readerVersion === null) ||
              (portable.captureOrigin === 'LIVE' && portable.surface !== null) ||
              (portable.surface !== null && (!validText(portable.surface, 200) || !validNonnegative(portable.readerVersion!) || portable.readerVersion! < 1))
            : portable.captureOrigin === 'LIVE'
              ? portable.surface !== null || portable.readerVersion !== null || portable.fidelity !== 'LIVE_CAPTURE'
              : !validText(portable.surface ?? '', 200) ||
                !validNonnegative(portable.readerVersion ?? -1) ||
                portable.readerVersion! < 1 ||
                portable.fidelity !== 'UNMAPPED_CURRENT_SCHEMA')
        ) {
          fail('ORIGIN_INPUT_MISMATCH');
        }
      } else if (
        portable.originClass !== portable.sourceKind ||
        portable.agentType !== null ||
        portable.surface !== null ||
        portable.readerVersion !== null ||
        portable.captureOrigin !== null ||
        portable.fidelity !== 'CANONICAL'
      ) {
        fail('ORIGIN_INPUT_MISMATCH');
      }
      const previous = { originAlias: portable.previousOriginAlias, ...descriptor };
      addAlias(sourceAliases, fact.sourceId, descriptor, lengthPrefixed([Buffer.from('PORTABLE_REEXPORT', 'ascii'), scj1(previous)]));
      continue;
    }
    if (fact.sourceKind === 'AGENT_CONVERSATION') {
      if (
        fact.originAgentRegistrationId === null ||
        fact.connectorInstallationId === null ||
        fact.nativeSessionId === null ||
        !validText(fact.originAgentRegistrationId) ||
        !validText(fact.connectorInstallationId) ||
        !validText(fact.nativeSessionId) ||
        (fact.revisionCount === 0
          ? fact.acceptedLiveTurnCount + fact.acceptedHistoryTurnCount === 0 || fact.evidenceCount !== 0
          : fact.liveRevisionCount + fact.historyBackfillRevisionCount !== fact.revisionCount) ||
        fact.evidenceCount !== fact.matchingOriginAgentEvidenceCount ||
        fact.evidenceCount !== fact.nonNullEvidenceAgentCount
      )
        fail('ORIGIN_INPUT_MISMATCH');
      const agentType = agentTypes.get(fact.originAgentRegistrationId);
      if (agentType === undefined) fail('ORIGIN_INPUT_MISMATCH');
      const metadataOnly = fact.revisionCount === 0;
      const hasHistory = (metadataOnly ? fact.acceptedHistoryTurnCount : fact.historyBackfillRevisionCount) > 0;
      const hasLive = (metadataOnly ? fact.acceptedLiveTurnCount : fact.liveRevisionCount) > 0;
      if (
        (!hasHistory && (fact.matchingHistoryStreamCount !== 0 || fact.matchingHistorySurface !== null || fact.matchingHistoryReaderVersion !== null)) ||
        (hasHistory &&
          !metadataOnly &&
          (fact.matchingHistoryStreamCount !== 1 ||
            fact.matchingHistorySurface === null ||
            fact.matchingHistoryReaderVersion === null ||
            !validText(fact.matchingHistorySurface, 200) ||
            !validNonnegative(fact.matchingHistoryReaderVersion) ||
            fact.matchingHistoryReaderVersion < 1))
      )
        fail('ORIGIN_INPUT_MISMATCH');
      if (
        metadataOnly &&
        hasHistory &&
        fact.matchingHistoryStreamCount === 1 &&
        (fact.matchingHistorySurface === null ||
          !validText(fact.matchingHistorySurface, 200) ||
          fact.matchingHistoryReaderVersion === null ||
          !validNonnegative(fact.matchingHistoryReaderVersion) ||
          fact.matchingHistoryReaderVersion < 1)
      )
        fail('ORIGIN_INPUT_MISMATCH');
      const descriptor: Omit<PortableOriginDescriptor, 'originAlias'> = {
        originClass: 'AGENT' as const,
        sourceKind: 'AGENT_CONVERSATION' as const,
        agentType,
        surface: hasHistory && fact.matchingHistoryStreamCount === 1 ? fact.matchingHistorySurface : null,
        readerVersion: hasHistory && fact.matchingHistoryStreamCount === 1 ? fact.matchingHistoryReaderVersion : null,
        captureOrigin: hasHistory ? (hasLive ? 'MIXED' : 'HISTORY_BACKFILL') : 'LIVE',
        fidelity: metadataOnly ? 'ACCEPTED_METADATA_ONLY' : hasHistory ? 'UNMAPPED_CURRENT_SCHEMA' : 'LIVE_CAPTURE',
      };
      addAlias(
        sourceAliases,
        fact.sourceId,
        descriptor,
        lengthPrefixed([Buffer.from('AGENT', 'ascii'), Buffer.from(fact.stableOriginKey), scj1(descriptorWithoutAlias(descriptor))]),
      );
      continue;
    }
    if (
      fact.originAgentRegistrationId !== null ||
      fact.connectorInstallationId !== null ||
      fact.nativeSessionId !== null ||
      fact.nonNullEvidenceAgentCount !== 0 ||
      fact.matchingOriginAgentEvidenceCount !== 0 ||
      fact.matchingHistoryStreamCount !== 0 ||
      fact.matchingHistorySurface !== null ||
      fact.matchingHistoryReaderVersion !== null
    )
      fail('ORIGIN_INPUT_MISMATCH');
    const originClass =
      fact.sourceKind === 'FILE'
        ? ('FILE' as const)
        : fact.sourceKind === 'VERIFIED_OBSERVATION'
          ? ('VERIFIED_OBSERVATION' as const)
          : fact.sourceKind === 'USER_COMMAND'
            ? ('USER_COMMAND' as const)
            : fact.sourceKind === 'WEB'
              ? ('WEB' as const)
              : fact.sourceKind === 'CAPABILITY_OUTPUT'
                ? ('CAPABILITY_OUTPUT' as const)
                : null;
    if (originClass === null) fail('ORIGIN_INPUT_MISMATCH');
    const descriptor = {
      originClass,
      sourceKind: fact.sourceKind,
      agentType: null,
      surface: null,
      readerVersion: null,
      captureOrigin: null,
      fidelity: 'CANONICAL' as const,
    };
    addAlias(sourceAliases, fact.sourceId, descriptor, lengthPrefixed([Buffer.from(originClass, 'ascii'), Buffer.from(fact.stableOriginKey)]));
  }

  const cognitionAliases = new Map<string, string>();
  for (const fact of cognitionFacts) {
    if (!validText(fact.primaryId)) fail('ORIGIN_INPUT_MISMATCH');
    const key = `${fact.originKind}\0${fact.primaryId}`;
    const descriptor = {
      originClass: 'COGNITION_DERIVATION' as const,
      sourceKind: null,
      agentType: null,
      surface: null,
      readerVersion: null,
      captureOrigin: null,
      fidelity: 'CANONICAL' as const,
    };
    if (fact.provenance === 'NATIVE') {
      if (
        !validText(fact.operationId) ||
        (fact.admissionDecisionId !== null && !validText(fact.admissionDecisionId)) ||
        (fact.originKind === 'REVISION' || fact.originKind === 'TOPIC') !== (fact.admissionDecisionId === null)
      ) {
        fail('ORIGIN_INPUT_MISMATCH');
      }
      addAlias(
        cognitionAliases,
        key,
        descriptor,
        lengthPrefixed([
          Buffer.from('COGNITION_DERIVATION', 'ascii'),
          Buffer.from(fact.originKind, 'ascii'),
          Buffer.from(fact.primaryId, 'utf8'),
          scj1({ admissionDecisionId: fact.admissionDecisionId, operationId: fact.operationId }),
        ]),
      );
    } else {
      if (!/^[A-Za-z0-9_-]{43}$/u.test(fact.previousOriginAlias)) fail('ORIGIN_INPUT_MISMATCH');
      addAlias(
        cognitionAliases,
        key,
        descriptor,
        lengthPrefixed([Buffer.from('PORTABLE_REEXPORT', 'ascii'), scj1({ originAlias: fact.previousOriginAlias, ...descriptor })]),
      );
    }
  }

  for (const generation of dataGenerations) {
    if (!validText(generation.targetKey) || !validNonnegative(generation.generation) || !validNonnegative(generation.updatedAtMs)) {
      fail('NONPORTABLE_DELETION_TARGET');
    }
    if (generation.targetType === 'source') {
      if (!sourceAliases.has(generation.targetKey)) fail('NONPORTABLE_DELETION_TARGET');
    } else if (generation.targetType !== 'USER' || userId === null || generation.targetKey !== userId) {
      fail('NONPORTABLE_DELETION_TARGET');
    }
  }
  for (const tombstone of dataTombstones) {
    if (
      tombstone.targetType !== 'source' ||
      tombstone.targetKey !== tombstone.sourceId ||
      sourceGenerations.get(tombstone.sourceId) !== tombstone.sourceGeneration ||
      !validNonnegative(tombstone.generation) ||
      !validNonnegative(tombstone.createdAtMs)
    )
      fail('NONPORTABLE_DELETION_TARGET');
  }

  const frozenDescriptors = [...descriptorsByAlias.values()]
    // Aliases are base64url ASCII, whose code-unit and UTF-8 byte orders are identical.
    .sort((left, right) => (left.originAlias < right.originAlias ? -1 : left.originAlias > right.originAlias ? 1 : 0))
    .map((descriptor) => Object.freeze({ ...descriptor }));
  const sourceAliasById = new Map(sourceAliases);
  const cognitionAliasByKey = new Map(cognitionAliases);
  return Object.freeze({
    sourceAlias(sourceId: string): string {
      const alias = sourceAliasById.get(sourceId);
      if (alias === undefined) fail('ORIGIN_INPUT_MISMATCH');
      return alias;
    },
    cognitionAlias(kind: 'REVISION' | 'RELATION' | 'TOPIC', primaryId: string): string | null {
      return cognitionAliasByKey.get(`${kind}\0${primaryId}`) ?? null;
    },
    *descriptors(): Iterable<PortableOriginDescriptor> {
      yield* frozenDescriptors;
    },
  });
}
