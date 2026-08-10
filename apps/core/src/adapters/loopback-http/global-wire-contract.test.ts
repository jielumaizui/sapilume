import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_CONTRACT_VERSION,
  ConnectorEventEnvelopeSchema,
  ExchangePreflightRequestSchema,
  ExchangePreflightResponseSchema,
} from '@sapilume/contracts/connector-contract';
import { ContextPackExplanationResponseSchema } from './contracts/context.js';
import { DataUseGrantCommandSchema } from './contracts/data-lifecycle.js';
import { HiveTileResponseSchema } from './contracts/hive.js';
import { ReadModelMetaSchema } from './contracts/read-model.js';
import { SourceDeleteCommandSchema, SourceLibraryResponseSchema } from './contracts/sources.js';
import { ControlCenterSessionSchema } from './contracts/system.js';
import { BrowserCognitionCommandRequestSchema } from './contracts/workshop.js';

const currentReadModel = {
  schemaVersion: 1,
  ownerWatermark: 0,
  readiness: 'CURRENT',
  backlogCount: 0,
  lastErrorCode: null,
} as const;

describe('Project-free connector v13 wire', () => {
  it('uses v13 without Project resolution fields', () => {
    expect(CONNECTOR_CONTRACT_VERSION).toBe(13);

    expect(
      ExchangePreflightRequestSchema.parse({
        agentType: 'codex',
        codexInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        nativeTurnId: 'turn-1',
        cwdHint: '/synthetic/worktree',
      }),
    ).not.toHaveProperty('projectHint');

    expect(
      ExchangePreflightResponseSchema.parse({
        contractVersion: 13,
        outcome: 'ELIGIBLE',
        captureEligible: true,
        contextEligible: true,
        captureGeneration: 1,
        contextGeneration: 1,
        deletionGeneration: 0,
        userAction: null,
      }),
    ).not.toHaveProperty('projectId');
  });

  it('strictly rejects every legacy Project field', () => {
    const preflight = {
      agentType: 'codex',
      codexInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeTurnId: 'turn-1',
      cwdHint: null,
    } as const;
    expect(ExchangePreflightRequestSchema.safeParse({ ...preflight, projectHint: null }).success).toBe(false);

    const event = {
      schemaVersion: 1,
      connectorType: 'codex',
      codexInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      bridgeRequestId: 'request-1',
      cwdHint: null,
      stopHookActive: null,
      payload: 'synthetic payload',
      occurredAtMs: 1,
      capturedAtMs: 2,
    } as const;
    expect(ConnectorEventEnvelopeSchema.safeParse(event).success).toBe(true);
    expect(ConnectorEventEnvelopeSchema.safeParse({ ...event, projectHint: null }).success).toBe(false);
    expect(ConnectorEventEnvelopeSchema.safeParse({ ...event, projectId: 'legacy' }).success).toBe(false);
  });

  it('freezes Project-free browser commands and global read surfaces', () => {
    expect(ReadModelMetaSchema.parse(currentReadModel)).toEqual(currentReadModel);
    expect('projects' in ControlCenterSessionSchema.shape).toBe(false);

    const command = {
      operation: 'REMEMBER',
      commandText: 'remember this',
      evidenceRefs: ['span-1'],
      exactQuote: null,
      cognitionId: null,
      expectedRevisionId: null,
      idempotencyKey: 'command-1',
    } as const;
    expect(BrowserCognitionCommandRequestSchema.safeParse(command).success).toBe(true);
    expect(BrowserCognitionCommandRequestSchema.safeParse({ ...command, projectId: 'legacy' }).success).toBe(false);
    expect(BrowserCognitionCommandRequestSchema.safeParse({ ...command, requestedScope: 'USER_GLOBAL' }).success).toBe(false);

    const grant = {
      useKind: 'NEW_CONVERSATION_CAPTURE',
      agentRegistrationId: null,
      processingLocation: null,
      providerId: null,
      profileGeneration: null,
    } as const;
    expect(DataUseGrantCommandSchema.safeParse(grant).success).toBe(true);
    expect(DataUseGrantCommandSchema.safeParse({ ...grant, projectId: null }).success).toBe(false);

    const deleteCommand = { expectedSourceGeneration: 1, confirm: true } as const;
    expect(SourceDeleteCommandSchema.safeParse(deleteCommand).success).toBe(true);
    expect(SourceDeleteCommandSchema.safeParse({ ...deleteCommand, projectId: 'legacy' }).success).toBe(false);

    const sources = { rows: [], nextCursor: null, readModel: currentReadModel } as const;
    expect(SourceLibraryResponseSchema.safeParse(sources).success).toBe(true);
    expect(SourceLibraryResponseSchema.safeParse({ ...sources, projectId: 'legacy' }).success).toBe(false);

    const tile = { layoutVersion: 1, cells: [], edges: [], readModel: currentReadModel } as const;
    expect(HiveTileResponseSchema.safeParse(tile).success).toBe(true);
    expect(HiveTileResponseSchema.safeParse({ ...tile, projectId: 'legacy' }).success).toBe(false);

    const explanation = {
      packId: 'pack-1',
      packIdentity: 'identity-1',
      runId: 'run-1',
      nativeTurnId: 'turn-1',
      evaluatedAtMs: 1,
      status: 'FROZEN',
      truncated: false,
      decisions: [],
    } as const;
    expect(ContextPackExplanationResponseSchema.safeParse(explanation).success).toBe(true);
    expect(ContextPackExplanationResponseSchema.safeParse({ ...explanation, projectId: 'legacy' }).success).toBe(false);
  });
});
