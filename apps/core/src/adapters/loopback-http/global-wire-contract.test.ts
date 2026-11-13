import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
  AgentConnectorEventEnvelopeSchema,
  AgentConnectorPreflightRequestSchema,
  AgentConnectorPreflightResponseSchema,
  agentConnectorCapabilityFingerprint,
} from '@sapilume/contracts/agent-connector-contract';
import { describe, expect, it } from 'vitest';
import { ContextPackExplanationResponseSchema, EvidenceAnswerQualificationStatusResponseSchema } from './contracts/context.js';
import { DataUseGrantCommandSchema } from './contracts/data-lifecycle.js';
import { GlobalSearchResponseSchema } from './contracts/discovery.js';
import { CognitionDetailResponseSchema, HiveTileResponseSchema } from './contracts/hive.js';
import { ReadModelMetaSchema } from './contracts/read-model.js';
import {
  CreateSourceFolderCommandSchema,
  OrganizeSourceCommandSchema,
  SourceDeleteCommandSchema,
  SourceDeletePreviewResponseSchema,
  SourceLibraryResponseSchema,
} from './contracts/sources.js';
import { ControlCenterSessionSchema } from './contracts/system.js';
import { ModelProfilePutCommandSchema } from './contracts/user-control.js';
import {
  BrowserCognitionCommandRequestSchema,
  CognitionDeliveryExceptionRequestSchema,
  CognitionOrganizationCreateRequestSchema,
  CognitionOrganizationResponseSchema,
} from './contracts/workshop.js';
import { encodeHiveTileResponse } from './hive-routes.js';

const currentReadModel = {
  schemaVersion: 1,
  ownerWatermark: 0,
  latestWrittenOwnerWatermark: 0,
  displayCacheGeneration: 0,
  permissionGeneration: 0,
  deletionGeneration: 0,
  readiness: 'CURRENT',
  backlogCount: 0,
  lastErrorCode: null,
} as const;

const identity = {
  agentType: 'codex',
  surfaceId: 'tui',
  connectorInstallationId: 'installation-1',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
} as const;

const exactSpan = {
  evidenceSpanId: 'span-1',
  sourceRevisionId: 'source-revision-1',
  sourceId: 'source-1',
  revisionSeq: 1,
  fragmentOrdinal: 0,
  role: 'DOCUMENT',
  linkRole: 'BASIS',
  linkOrdinal: 0,
  startUtf8Byte: 0,
  endUtf8Byte: 12,
  quoteSha256: 'a'.repeat(64),
  lineStart: 1,
  lineEnd: 1,
} as const;

const retrievalTrace = {
  evaluatedAtMs: 1,
  cognitionWatermark: '1',
  contextWatermark: 0,
  eligibilityDigest: '0'.repeat(64),
  deletionGeneration: 0,
  rejectionCounts: {
    DELIVERY_DENIED: 0,
    INFLUENCE_NOT_RETRIEVAL: 0,
    NOT_YET_EFFECTIVE: 0,
    TEMPORALLY_EXPIRED: 0,
  },
  eligibleCount: 0,
  lexicalCandidateCount: 0,
  lexicalState: 'USED',
  vectorCandidateCount: 0,
  vectorState: 'DISABLED_INDEX',
  vectorReceipt: null,
  relationCandidateCount: 0,
  relationState: 'NOT_USED_NO_SEEDS',
  rerankCandidateCount: 0,
  rerankState: 'DISABLED_PROFILE',
  rerankReceipt: null,
} as const;

describe('Project-free multi-Agent connector wire', () => {
  it.each([
    [{ kind: 'STANDING' }, true],
    [{ kind: 'EFFECTIVE_FROM', effectiveFromMs: 10 }, true],
    [{ kind: 'EXPIRES_AT', expiresAtMs: 20 }, true],
    [{ kind: 'EFFECTIVE_DURING', effectiveFromMs: 10, expiresAtMs: 20 }, true],
    [{ kind: 'EFFECTIVE_DURING', effectiveFromMs: 20, expiresAtMs: 20 }, false],
    [{ kind: 'EFFECTIVE_DURING', effectiveFromMs: 21, expiresAtMs: 20 }, false],
    [{ kind: 'EFFECTIVE_FROM', effectiveFromMs: -1 }, false],
    [{ kind: 'EXPIRES_AT', expiresAtMs: Number.MAX_SAFE_INTEGER + 1 }, false],
    [{ kind: 'EFFECTIVE_WINDOW', effectiveFromMs: 10, expiresAtMs: 20 }, false],
  ])('validates Hive detail temporal validity %j', (temporalValidity, accepted) => {
    const detail = {
      cognitionId: 'cognition-1',
      cognitiveRevisionId: 'revision-1',
      statement: 'canonical statement',
      type: 'WorldClaim',
      applicability: { summary: 'fixture', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity,
      uncertainty: 0,
      assertion: 'AUTO_DERIVED',
      provenanceHealth: 'HEALTHY',
      sourceIds: [],
      createdByOperationId: null,
      evidenceRefs: [],
      contextPackId: null,
      judgmentStandard: null,
      quality: { freshness: 'FRESH', findings: [], findingCount: 0, findingsTruncated: false, evaluatedAtMs: 0 },
    };
    const result = CognitionDetailResponseSchema.safeParse(detail);
    expect(result.success).toBe(accepted);
    if (result.success) expect(result.data.temporalValidity).toEqual(temporalValidity);
  });

  it('uses the shared v2 wire without Project resolution fields', () => {
    expect(AGENT_CONNECTOR_CONTRACT_VERSION).toBe(17);

    expect(
      AgentConnectorPreflightRequestSchema.parse({
        ...identity,
        nativeSessionId: 'session-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        nativeTurnId: 'turn-1',
        cwdHint: '/synthetic/worktree',
      }),
    ).not.toHaveProperty('projectHint');

    expect(
      AgentConnectorPreflightResponseSchema.parse({
        contractVersion: 17,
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
      ...identity,
      nativeSessionId: 'session-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeTurnId: 'turn-1',
      cwdHint: null,
    } as const;
    expect(AgentConnectorPreflightRequestSchema.safeParse({ ...preflight, projectHint: null }).success).toBe(false);

    const event = {
      schemaVersion: 2,
      nativeEvent: null,
      ...identity,
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      role: 'USER',
      finality: null,
      bridgeRequestId: 'request-1',
      cursor: null,
      gap: null,
      cwdHint: null,
      payload: 'synthetic payload',
      occurredAtMs: 1,
      capturedAtMs: 2,
    } as const;
    expect(AgentConnectorEventEnvelopeSchema.safeParse(event).success).toBe(true);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...event, projectHint: null }).success).toBe(false);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...event, projectId: 'legacy' }).success).toBe(false);
  });

  it('accepts the shared maximum UTF-8 payload and rejects one byte more', () => {
    const event = {
      schemaVersion: 2,
      nativeEvent: null,
      ...identity,
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      role: 'USER',
      finality: null,
      bridgeRequestId: 'request-payload-boundary',
      cursor: null,
      gap: null,
      cwdHint: null,
      occurredAtMs: null,
      capturedAtMs: 1,
    } as const;
    const maximum = 'x'.repeat(AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...event, payload: maximum }).success).toBe(true);
    expect(AgentConnectorEventEnvelopeSchema.safeParse({ ...event, payload: `${maximum}x` }).success).toBe(false);
  });

  it('freezes Project-free browser commands and global read surfaces', () => {
    expect(ReadModelMetaSchema.parse(currentReadModel)).toEqual(currentReadModel);
    expect('projects' in ControlCenterSessionSchema.shape).toBe(false);

    const profileSave = {
      endpointUrl: 'https://models.example.com/v1/chat/completions',
      modelId: 'model-a',
      credential: { action: 'keep' },
      inputBudgetTokens: 4096,
      outputBudgetTokens: 1024,
      timeoutMs: 30_000,
    } as const;
    expect(ModelProfilePutCommandSchema.safeParse(profileSave).success).toBe(true);
    expect(
      ModelProfilePutCommandSchema.safeParse({
        ...profileSave,
        profileId: 'profile-a',
        expectedGeneration: 2,
      }).success,
    ).toBe(true);
    expect(ModelProfilePutCommandSchema.safeParse({ ...profileSave, profileId: 'profile-a' }).success).toBe(false);
    expect(ModelProfilePutCommandSchema.safeParse({ ...profileSave, expectedGeneration: 2 }).success).toBe(false);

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
    expect(
      CognitionOrganizationCreateRequestSchema.safeParse({
        displayName: 'Systems',
        idempotencyKey: 'topic-create-1',
      }).success,
    ).toBe(true);
    expect(CognitionOrganizationCreateRequestSchema.safeParse({ displayName: 'Systems' }).success).toBe(false);
    expect(
      CognitionOrganizationCreateRequestSchema.safeParse({
        displayName: 'Systems',
        idempotencyKey: 'topic-create-1',
        projectId: 'legacy',
      }).success,
    ).toBe(false);
    expect(CognitionDeliveryExceptionRequestSchema.safeParse({ decision: 'INHERIT' }).success).toBe(true);
    expect(
      CognitionOrganizationResponseSchema.safeParse({
        cognitionId: 'cognition-1',
        topics: [],
        collections: [],
        deliveryExceptions: [{ agentRegistrationId: 'agent-1', decision: 'DENY' }],
        nextCursor: null,
      }).success,
    ).toBe(true);

    const grant = {
      useKind: 'NEW_CONVERSATION_CAPTURE',
      agent: { mode: 'ANY' },
      processingLocation: { mode: 'ANY' },
      provider: { mode: 'ANY' },
      profileGeneration: { mode: 'ANY' },
    } as const;
    expect(DataUseGrantCommandSchema.safeParse(grant).success).toBe(true);
    expect(DataUseGrantCommandSchema.safeParse({ ...grant, projectId: null }).success).toBe(false);
    expect(
      DataUseGrantCommandSchema.safeParse({
        ...grant,
        agent: null,
      }).success,
    ).toBe(false);
    expect(
      DataUseGrantCommandSchema.safeParse({
        ...grant,
        useKind: 'CONTEXT_DELIVERY',
      }).success,
    ).toBe(false);
    expect(
      DataUseGrantCommandSchema.safeParse({
        ...grant,
        useKind: 'CONTEXT_DELIVERY',
        agent: { mode: 'EXACT', value: 'agent-1' },
      }).success,
    ).toBe(true);
    // Model processing must carry the complete exact remote authorization cut.
    const exactModelGrant = {
      useKind: 'MODEL_PROCESSING',
      processingLocation: { mode: 'EXACT', value: 'REMOTE' },
      provider: { mode: 'EXACT', value: 'provider-1' },
      profileGeneration: { mode: 'EXACT', value: 2 },
      modelRole: { mode: 'EXACT', value: 'LLM' },
      modelPurpose: { mode: 'EXACT', value: 'COGNITION_INTERPRETATION' },
      destinationFingerprint: { mode: 'EXACT', value: `sha256:${'d'.repeat(64)}` },
    } as const;
    expect(DataUseGrantCommandSchema.safeParse(exactModelGrant).success).toBe(true);
    for (const incomplete of [
      { processingLocation: { mode: 'ANY' } },
      { provider: { mode: 'ANY' } },
      { profileGeneration: { mode: 'ANY' } },
      { modelRole: { mode: 'ANY' } },
      { modelPurpose: { mode: 'ANY' } },
      { destinationFingerprint: { mode: 'ANY' } },
    ]) {
      expect(
        DataUseGrantCommandSchema.safeParse({
          ...exactModelGrant,
          ...incomplete,
        }).success,
      ).toBe(false);
    }
    expect(
      DataUseGrantCommandSchema.safeParse({
        ...grant,
        provider: { mode: 'EXACT', value: 'provider-1' },
      }).success,
    ).toBe(false);

    const deleteCommand = {
      mode: 'DELETE_SOURCE_KEEP_COGNITION',
      expectedSourceGeneration: 1,
      confirm: true,
    } as const;
    expect(SourceDeleteCommandSchema.safeParse(deleteCommand).success).toBe(true);
    expect(SourceDeleteCommandSchema.safeParse({ ...deleteCommand, projectId: 'legacy' }).success).toBe(false);

    const cascadePreview = {
      mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
      previewId: 'preview-1',
      sourceId: 'source-1',
      sourceDisplayName: 'Evidence',
      sourceGeneration: 1,
      deletionGeneration: 0,
      cognitionWatermark: 7,
      currentHeadDigest: 'a'.repeat(64),
      candidateDigest: 'b'.repeat(64),
      candidateCount: 1,
      candidateBytes: 128,
      deleteCount: 1,
      degradeCount: 2,
      keepCount: 3,
      createdAtMs: 1,
      expiresAtMs: 2,
      items: [
        {
          ordinal: 0,
          cognitionId: 'cognition-1',
          currentRevisionId: 'revision-1',
          cognitionType: 'WorldClaim',
          statementExcerpt: 'A content-safe statement.',
          action: 'RETRACT',
          provenanceHealth: 'HEALTHY',
          basisCount: 1,
        },
      ],
      nextOrdinal: null,
    } as const;
    expect(SourceDeletePreviewResponseSchema.safeParse(cascadePreview).success).toBe(true);
    expect(
      SourceDeletePreviewResponseSchema.safeParse({
        ...cascadePreview,
        currentHeadDigest: undefined,
      }).success,
    ).toBe(false);

    const sources = {
      rows: [],
      totalCount: 0,
      nextCursor: null,
      exactQuoteReadiness: 'CURRENT',
      readModel: currentReadModel,
    } as const;
    expect(SourceLibraryResponseSchema.safeParse(sources).success).toBe(true);
    expect(SourceLibraryResponseSchema.safeParse({ ...sources, projectId: 'legacy' }).success).toBe(false);
    expect(
      CreateSourceFolderCommandSchema.safeParse({
        parentFolderId: null,
        displayName: '界'.repeat(170),
      }).success,
    ).toBe(true);
    expect(
      CreateSourceFolderCommandSchema.safeParse({
        parentFolderId: null,
        displayName: '界'.repeat(171),
      }).success,
    ).toBe(false);
    expect(
      CreateSourceFolderCommandSchema.safeParse({
        parentFolderId: null,
        displayName: '   ',
      }).success,
    ).toBe(false);
    expect(
      OrganizeSourceCommandSchema.safeParse({
        displayName: '🙂'.repeat(129),
        folderId: null,
        expectedOrganizationRevision: 1,
      }).success,
    ).toBe(false);
  });

  it('freezes bounded Hive tile and byte-budget surfaces', () => {
    const tile = {
      layoutVersion: 1,
      cells: [],
      edges: [],
      edgeWindow: {
        requestedLimit: 1200,
        returnedCount: 0,
        hasMore: false,
        pathsOmitted: false,
        omissionReasons: [],
      },
      readModel: currentReadModel,
    } as const;
    expect(HiveTileResponseSchema.safeParse(tile).success).toBe(true);
    expect(HiveTileResponseSchema.safeParse({ ...tile, edgeWindow: undefined }).success).toBe(false);
    expect(
      HiveTileResponseSchema.safeParse({
        ...tile,
        edgeWindow: { ...tile.edgeWindow, returnedCount: 1 },
      }).success,
    ).toBe(false);
    expect(HiveTileResponseSchema.safeParse({ ...tile, projectId: 'legacy' }).success).toBe(false);
    expect(
      HiveTileResponseSchema.safeParse({
        ...tile,
        cells: [
          {
            cognitionId: 'workshop-only',
            cognitiveRevisionId: 'proposal-only',
            title: 'not final truth',
            cognitionType: 'ProcedureHypothesis',
            axialQ: 0,
            axialR: 0,
            tileQ: 0,
            tileR: 0,
            layoutVersion: 1,
            freshnessStatus: 'FRESH',
            qualityFindingCount: 0,
          },
        ],
      }).success,
    ).toBe(false);

    const ownerTile = {
      layoutVersion: 1,
      cells: [],
      edges: [
        {
          relationId: 'relation-1',
          cognitionId: 'cognition-1',
          relatedCognitionId: 'cognition-2',
          relation: 'RELATED' as const,
          axialQ: 0,
          axialR: 0,
          relatedAxialQ: 1,
          relatedAxialR: 0,
        },
      ],
      edgeWindow: {
        requestedLimit: 1200,
        returnedCount: 1,
        hasMore: false,
        pathsOmitted: false,
        omissionReasons: [],
      },
    } as const;
    const completeTile = encodeHiveTileResponse(ownerTile, currentReadModel);
    expect(completeTile).not.toBeNull();
    expect(HiveTileResponseSchema.safeParse(JSON.parse(completeTile!)).success).toBe(true);
    const byteLimit = Buffer.byteLength(completeTile!) - 1;
    const byteBoundTile = encodeHiveTileResponse(ownerTile, currentReadModel, byteLimit);
    expect(byteBoundTile).not.toBeNull();
    expect(Buffer.byteLength(byteBoundTile!)).toBeLessThanOrEqual(byteLimit);
    expect(JSON.parse(byteBoundTile!)).toMatchObject({
      edges: [],
      edgeWindow: {
        returnedCount: 0,
        hasMore: true,
        omissionReasons: ['RESPONSE_BYTE_BUDGET'],
      },
    });
    expect(
      HiveTileResponseSchema.safeParse({
        ...tile,
        cells: [
          {
            cognitionId: 'cognition-1',
            cognitiveRevisionId: 'revision-1',
            title: '',
            cognitionType: 'WorldClaim',
            axialQ: 0,
            axialR: 0,
            tileQ: 0,
            tileR: 0,
            layoutVersion: 1,
            freshnessStatus: 'FRESH',
            qualityFindingCount: 0,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('freezes context explanation and exact evidence qualification surfaces', () => {
    const explanation = {
      packId: 'pack-1',
      packIdentity: 'identity-1',
      consumerKind: 'AGENT_RUN',
      commandId: null,
      problemId: null,
      executionId: null,
      runId: 'run-1',
      nativeTurnId: 'turn-1',
      evaluatedAtMs: 1,
      status: 'FROZEN',
      truncated: false,
      retrievalTrace,
      evidenceAnswer: { kind: 'UNAVAILABLE_HISTORICAL' },
      selectedDecision: null,
      decisions: [],
    } as const;
    expect(ContextPackExplanationResponseSchema.safeParse(explanation).success).toBe(true);
    expect(
      ContextPackExplanationResponseSchema.safeParse({
        ...explanation,
        retrievalTrace: { ...retrievalTrace, vectorState: 'DISABLED_POLICY', rerankState: 'DISABLED_POLICY' },
      }).success,
    ).toBe(true);
    expect(ContextPackExplanationResponseSchema.safeParse({ ...explanation, projectId: 'legacy' }).success).toBe(false);
    const evidenceExplanation = {
      ...explanation,
      selectedDecision: {
        cognitionId: 'cognition-1',
        cognitiveRevisionId: 'revision-1',
        outcome: 'INCLUDED',
        reasonCodes: ['INCLUDED_APPLICABILITY_MATCH'],
        item: {
          cognitionId: 'cognition-1',
          cognitiveRevisionId: 'revision-1',
          statement: 'Canonical owner',
          type: 'UserDirective',
          applicabilitySummary: 'global',
          allowedInfluence: ['RETRIEVAL'],
          temporalSummary: '{"kind":"STANDING"}',
          uncertainty: 0,
          provenanceHealth: 'HEALTHY',
          evidenceState: 'PACKAGED',
          evidenceSpans: [exactSpan],
        },
      },
      decisions: [
        {
          cognitionId: 'cognition-1',
          cognitiveRevisionId: 'revision-1',
          outcome: 'INCLUDED',
          reasonCodes: ['INCLUDED_APPLICABILITY_MATCH'],
          item: {
            cognitionId: 'cognition-1',
            cognitiveRevisionId: 'revision-1',
            statement: 'Canonical owner',
            type: 'UserDirective',
            applicabilitySummary: 'global',
            allowedInfluence: ['RETRIEVAL'],
            temporalSummary: '{"kind":"STANDING"}',
            uncertainty: 0,
            provenanceHealth: 'HEALTHY',
            evidenceState: 'PACKAGED',
            evidenceSpans: [exactSpan],
          },
        },
      ],
    } as const;
    expect(ContextPackExplanationResponseSchema.safeParse(evidenceExplanation).success).toBe(true);
    const citedExplanation = {
      ...evidenceExplanation,
      evidenceAnswer: {
        kind: 'ANSWER',
        claims: [{ text: 'Canonical owner', evidenceSpanIds: ['span-1'] }],
        qualificationId: 'qualification-1',
        bindingDigest: 'b'.repeat(64),
        retrievalMode: 'L1V0N0R0',
        permissionId: 'permission-1',
        permissionGeneration: 1,
      },
    } as const;
    expect(ContextPackExplanationResponseSchema.safeParse(citedExplanation).success).toBe(true);
    const secondDecision = {
      cognitionId: 'cognition-2',
      cognitiveRevisionId: 'revision-2',
      outcome: 'INCLUDED',
      reasonCodes: ['INCLUDED_TASK_RELEVANT'],
      item: {
        ...evidenceExplanation.decisions[0].item,
        cognitionId: 'cognition-2',
        cognitiveRevisionId: 'revision-2',
        statement: 'Second owner',
        evidenceSpans: [{ ...exactSpan, evidenceSpanId: 'span-2' }],
      },
    } as const;
    const crossCognitionAnswer = {
      ...citedExplanation,
      evidenceAnswer: {
        ...citedExplanation.evidenceAnswer,
        claims: [{ text: 'The second owner supplies the evidence.', evidenceSpanIds: ['span-2'] }],
      },
      decisions: [evidenceExplanation.decisions[0], secondDecision],
    } as const;
    expect(ContextPackExplanationResponseSchema.safeParse(crossCognitionAnswer).success).toBe(true);
    expect(ContextPackExplanationResponseSchema.safeParse({ ...crossCognitionAnswer, decisions: [evidenceExplanation.decisions[0]] }).success).toBe(false);
    const excludedDecision = {
      cognitionId: 'cognition-excluded',
      cognitiveRevisionId: 'revision-excluded',
      outcome: 'EXCLUDED',
      reasonCodes: ['EXCLUDED_LOW_RELEVANCE'],
      item: null,
    } as const;
    expect(
      ContextPackExplanationResponseSchema.safeParse({
        ...citedExplanation,
        selectedDecision: excludedDecision,
        decisions: [evidenceExplanation.decisions[0], excludedDecision],
      }).success,
    ).toBe(true);
    expect(ContextPackExplanationResponseSchema.safeParse({ ...crossCognitionAnswer, selectedDecision: null }).success).toBe(true);
    expect(
      ContextPackExplanationResponseSchema.safeParse({
        ...citedExplanation,
        evidenceAnswer: {
          ...citedExplanation.evidenceAnswer,
          claims: [{ text: 'Unsupported', evidenceSpanIds: ['span-foreign'] }],
        },
      }).success,
    ).toBe(false);
    expect(
      ContextPackExplanationResponseSchema.safeParse({
        ...evidenceExplanation,
        selectedDecision: null,
        decisions: [
          {
            ...evidenceExplanation.decisions[0],
            item: { ...evidenceExplanation.decisions[0].item, evidenceSpans: [] },
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      ContextPackExplanationResponseSchema.safeParse({
        ...evidenceExplanation,
        selectedDecision: null,
        decisions: [
          {
            ...evidenceExplanation.decisions[0],
            item: {
              ...evidenceExplanation.decisions[0].item,
              evidenceState: 'UNAVAILABLE_HISTORICAL',
              evidenceSpans: [],
            },
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      ContextPackExplanationResponseSchema.safeParse({
        ...evidenceExplanation,
        selectedDecision: null,
        decisions: [
          {
            ...evidenceExplanation.decisions[0],
            item: {
              ...evidenceExplanation.decisions[0].item,
              evidenceState: 'UNAVAILABLE_HISTORICAL',
            },
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      ContextPackExplanationResponseSchema.safeParse({
        ...evidenceExplanation,
        selectedDecision: null,
        decisions: [
          {
            ...evidenceExplanation.decisions[0],
            item: {
              ...evidenceExplanation.decisions[0].item,
              evidenceSpans: [{ ...exactSpan, quote: 'forbidden copy' }],
            },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('freezes global search and qualified evidence answer surfaces', () => {
    const search = {
      query: 'owner',
      groups: {
        cognitions: [
          {
            id: 'cognition-1',
            title: 'Canonical owner',
            detail: 'UserDirective',
            occurredAtMs: 1,
            evidenceSpans: [exactSpan],
          },
        ],
        sources: [],
        workshopArtifacts: [],
      },
      projections: {
        cognitions: 'CURRENT',
        sources: currentReadModel,
        workshop: currentReadModel,
      },
      cognitionRetrieval: { state: 'CURRENT', trace: retrievalTrace },
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' },
    } as const;
    expect(GlobalSearchResponseSchema.safeParse(search).success).toBe(true);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        cognitionRetrieval: {
          state: 'CURRENT',
          trace: { ...retrievalTrace, vectorState: 'DISABLED_POLICY', rerankState: 'DISABLED_POLICY' },
        },
      }).success,
    ).toBe(true);
    const citedAnswer = {
      kind: 'ANSWER',
      claims: [{ text: 'Canonical owner', evidenceSpanIds: ['span-1'] }],
      qualificationId: 'qualification-1',
      bindingDigest: 'b'.repeat(64),
      retrievalMode: 'L1V0N0R0',
      permissionId: 'permission-1',
      permissionGeneration: 1,
    } as const;
    expect(GlobalSearchResponseSchema.safeParse({ ...search, evidenceAnswer: citedAnswer }).success).toBe(true);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        evidenceAnswer: { ...citedAnswer, retrievalMode: 'L1V1N0R0' },
      }).success,
    ).toBe(false);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        cognitionRetrieval: { state: 'INDEX_STALE', trace: null },
        evidenceAnswer: citedAnswer,
      }).success,
    ).toBe(false);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        evidenceAnswer: {
          ...citedAnswer,
          claims: [{ text: 'Unsupported', evidenceSpanIds: ['span-foreign'] }],
        },
      }).success,
    ).toBe(false);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        groups: {
          ...search.groups,
          cognitions: [
            ...search.groups.cognitions,
            {
              ...search.groups.cognitions[0],
              id: 'cognition-2',
              evidenceSpans: [{ ...exactSpan, sourceId: 'source-conflict' }],
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        cognitionRetrieval: { state: 'CURRENT', trace: null },
      }).success,
    ).toBe(false);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        cognitionRetrieval: { state: 'INDEX_STALE', trace: retrievalTrace },
      }).success,
    ).toBe(false);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        cognitionRetrieval: {
          state: 'CURRENT',
          trace: { ...retrievalTrace, eligibilityDigest: null },
        },
      }).success,
    ).toBe(false);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        cognitionRetrieval: {
          state: 'CURRENT',
          trace: { ...retrievalTrace, vectorState: 'USED', vectorReceipt: null },
        },
      }).success,
    ).toBe(false);
    expect(
      GlobalSearchResponseSchema.safeParse({
        ...search,
        cognitionRetrieval: {
          state: 'CURRENT',
          trace: { ...retrievalTrace, rerankState: 'USED', rerankReceipt: null },
        },
      }).success,
    ).toBe(false);

    expect(
      EvidenceAnswerQualificationStatusResponseSchema.safeParse({
        state: 'QUALIFIED',
        qualifiedModes: 1,
        executableModes: 2,
        modelIdentityKind: 'IMMUTABLE_REVISION',
        expiresAtMs: null,
      }).success,
    ).toBe(false);
    expect(
      EvidenceAnswerQualificationStatusResponseSchema.safeParse({
        state: 'PROFILE_UNAVAILABLE',
        qualifiedModes: 0,
        executableModes: 0,
        modelIdentityKind: 'IMMUTABLE_REVISION',
        expiresAtMs: null,
      }).success,
    ).toBe(false);
    expect(
      EvidenceAnswerQualificationStatusResponseSchema.safeParse({
        state: 'QUALIFIED',
        qualifiedModes: 2,
        executableModes: 2,
        modelIdentityKind: 'IMMUTABLE_REVISION',
        expiresAtMs: 100,
      }).success,
    ).toBe(false);
    expect(
      EvidenceAnswerQualificationStatusResponseSchema.safeParse({
        state: 'QUALIFIED',
        qualifiedModes: 2,
        executableModes: 2,
        modelIdentityKind: 'MUTABLE_ALIAS',
        expiresAtMs: null,
      }).success,
    ).toBe(false);
  });
});
