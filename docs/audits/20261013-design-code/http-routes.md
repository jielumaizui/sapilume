# Surface audit topology

Candidate: product dd0827e6; blueprint a8b57c7. Static implementation audit, not fresh native-platform or end-to-end proof.

## HTTP route families and exact owners

### agent-connector-routes.ts
Owners: connectorBootstrapCredential, connectorFor, retireSessionObservation
- GET /internal/v2/connector/status/:agentType
- POST /internal/v2/connector/bootstrap
- POST /internal/v2/connector/session-ended
- POST /internal/v2/connector/preflight
- POST /internal/v2/connector/events
- POST /internal/v2/connector/context
- POST /internal/v2/connector/context/replay
- POST /internal/v2/connector/context/request
- POST /internal/v2/connector/capability
- POST /internal/v2/connector/run-boundary
- POST /internal/v2/connector/context/handoff

### agent-runtime-routes.ts
Owners: agentGateway, agentRuntime, context, dataLifecycle, runFeedback, transaction, userControl
- GET /api/v1/agent-runs
- GET /api/v1/agent-runs/:runId
- GET /api/v1/agent-runs/:runId/facts
- POST /api/v1/agent-runs/:runId/feedback
- POST /api/v1/agent-runs/:runId/stop
- POST /api/v1/agent-runs/:runId/end-coordination
- PUT /api/v1/agent-runs/:runId/suggestion-dismissals/:reason
- POST /api/v1/agent-runs/:runId/deletion-previews
- DELETE /api/v1/agent-runs/:runId
- GET /api/v1/agent-run-deletions/:operationId

### autonomy-routes.ts
Owners: agentGateway, autonomySetup, transaction, userControl
- GET /api/v1/autonomy
- POST /api/v1/autonomy

### capability-learning-routes.ts
Owners: capabilityLearning, evolution
- GET /api/v1/improvements/learning-method-opportunity
- POST /api/v1/improvements/learning-methods/:id/activate
- POST /api/v1/improvements/learning-methods/rollback
- GET /api/v1/improvements/capabilities
- POST /api/v1/improvements/capabilities/:id/activate

### capability-routes.ts
Owners: capabilityCommands
- POST /api/v1/problems
- GET /api/v1/problems
- GET /api/v1/problems/:id
- POST /api/v1/capability-executions
- GET /api/v1/capability-executions/:id
- POST /api/v1/capability-executions/:id/cancel
- POST /api/v1/capability-executions/:id/continue
- POST /api/v1/problems/:id/outcomes

### context-routes.ts
Owners: context
- GET /api/v1/context-packs/:packId/explanation
- POST /api/v1/context-packs/:packId/render-receipt
- GET /api/v1/evidence-answer/qualification
- POST /api/v1/evidence-answer/qualification

### conversation-history-routes.ts
Owners: conversationHistoryDiscovery, sourceEvidence, userControl
- GET /api/v1/conversation-history/streams
- POST /api/v1/conversation-history/session-discoveries
- POST /api/v1/conversation-history/streams/:streamId/discovery
- GET /api/v1/conversation-history/streams/:streamId
- POST /api/v1/conversation-history/streams/:streamId/import-previews
- POST /api/v1/conversation-history/import-previews/:requestId/confirm
- POST /api/v1/conversation-history/streams/:streamId/imports
- GET /api/v1/conversation-history/import-operations/:operationId

### data-lifecycle-routes.ts
Owners: activityLog, dataLifecycle, transaction, userControl
- POST /api/v1/data-use-grants
- POST /api/v1/data-use-grants/revoke
- GET /api/v1/data-use-grants/history

### diagnostics-routes.ts
Owners: activityLog, context, diagnosticsReadModel, evolution, supportBundle, transaction
- GET /api/v1/diagnostics/f1
- POST /api/v1/diagnostics/recheck
- GET /api/v1/diagnostics/storage
- POST /api/v1/diagnostics/storage/cleanup
- POST /api/v1/diagnostics/support/preview
- POST /api/v1/diagnostics/support/create

### directory-bindings-routes.ts
Owners: dataLifecycle, sourceDirectorySync, sourceEvidence, userControl
- POST /api/v1/directory-bindings/preview
- POST /api/v1/directory-bindings
- GET /api/v1/directory-bindings
- GET /api/v1/directory-bindings/:bindingId
- POST /api/v1/directory-bindings/:bindingId/scans
- POST /api/v1/directory-bindings/:bindingId/retire

### discovery-routes.ts
Owners: cognitionLexicalIndex, globalDiscoveryReadModel, readModelStatus
- GET /api/v1/search
- GET /api/v1/garden-summary

### evolution-routes.ts
Owners: dataLifecycle, evolution, sourceEvidence, userControl
- GET /api/v1/evolution
- POST /api/v1/evolution/configure
- POST /api/v1/evolution/grants
- GET /api/v1/evolution/evaluations
- POST /api/v1/evolution/evaluations
- POST /api/v1/evolution/evaluations/:evaluationId/decision-holdout
- POST /api/v1/evolution/decision-auto-activate
- GET /api/v1/evolution/evaluations/:evaluationId
- POST /api/v1/evolution/evaluations/:evaluationId/cancel
- POST /api/v1/evolution/judgments
- POST /api/v1/evolution/acceptability
- POST /api/v1/evolution/shadow
- POST /api/v1/evolution/shadow/:id/cancel
- POST /api/v1/evolution/requalify
- POST /api/v1/evolution/activate
- POST /api/v1/evolution/policies/rollback
- POST /api/v1/evolution/policies/resume
- POST /api/v1/evolution/policies/qualify-qa
- POST /api/v1/evolution/nudges/limit
- POST /api/v1/evolution/nudges/presented
- POST /api/v1/evolution/nudges/feedback

### export-routes.ts
Owners: humanReadableExport, userControl
- POST /api/v1/exports/preview
- POST /api/v1/exports
- GET /api/v1/exports/current
- POST /api/v1/exports/current/cancel

### hive-routes.ts
Owners: cognition, cognitionHiveReadModel, cognitionMocReadModel, cognitionQuality, context, judgmentStandards, readModelStatus
- GET /api/v1/cognitions/:cognitionId
- GET /api/v1/cognition-hive/moc
- GET /api/v1/cognition-hive/moc/:nodeKind/:nodeId

### judgment-routes.ts
Owners: decisionSupportEnvelope, externalEvidenceRequest, externalEvidenceSearch, externalSearchAuthorization, externalSearchProfile, judgmentReviewCommands, judgmentReviews, judgmentStandards, p5Settings, sessions, transaction
- GET /api/v1/p5/settings
- POST /api/v1/p5/settings
- GET /api/v1/p5/decision-support/envelope
- POST /api/v1/p5/decision-support/envelope/approval-text
- POST /api/v1/p5/decision-support/envelope
- POST /api/v1/p5/decision-support/envelope/revoke
- GET /api/v1/p5/external-search/profile
- POST /api/v1/p5/external-search/profile
- POST /api/v1/p5/external-search/profile/allowance/refresh
- GET /api/v1/p5/external-search/authorization
- GET /api/v1/p5/external-search/authorization/preconditions
- POST /api/v1/p5/external-search/authorization
- POST /api/v1/p5/external-search/authorization/revoke
- POST /api/v1/p5/external-search/requests
- POST /api/v1/p5/external-search/automatic-query-confirmations
- POST /api/v1/p5/external-search/operations
- GET /api/v1/p5/external-search/plans/:planId/operation
- GET /api/v1/p5/external-search/operations/:operationId
- GET /api/v1/p5/external-search/operations/:operationId/results
- GET /api/v1/cognition/judgment-standards/:cognitionId/external-evidence-plan
- GET /api/v1/cognition/judgment-standards/:cognitionId/external-evidence-checkpoints/:checkpointId/plan
- GET /api/v1/cognition/judgment-standards/:cognitionId/external-evidence-progress
- POST /api/v1/cognition/judgment-standards
- POST /api/v1/cognition/judgment-standards/:cognitionId/corrections
- GET /api/v1/cognition/judgment-standards/:cognitionId
- GET /api/v1/cognition/judgment-reviews
- GET /api/v1/cognition/judgment-reviews/findings
- POST /api/v1/cognition/judgment-reviews/:opportunityId/prepare
- POST /api/v1/cognition/judgment-reviews/:opportunityId/render
- POST /api/v1/cognition/judgment-reviews/:opportunityId/answers
- POST /api/v1/cognition/judgment-reviews/:opportunityId/snooze
- POST /api/v1/cognition/judgment-reviews/:opportunityId/dismiss

### portable-archive-routes.ts
Owners: portableArchive, userControl
- POST /api/v1/portable-archives/preview
- POST /api/v1/portable-archives/:operationId/start
- GET /api/v1/portable-archives/:operationId
- POST /api/v1/portable-archives/:operationId/cancel

### portable-restore-routes.ts
Owners: portableRestore, userControl
- POST /api/v1/portable-restores/preview
- POST /api/v1/portable-restores/:operationId/confirm
- POST /api/v1/portable-restores/:operationId/cancel

### sources-routes.ts
Owners: configurationCatalog, dataLifecycle, readModelStatus, sourceDeletionCommands, sourceEvidence, sourceIngestion, sourceLibraryReadModel, userControl
- POST /api/v1/sources/files
- GET /api/v1/sources
- GET /api/v1/source-folders
- POST /api/v1/source-folders
- PATCH /api/v1/source-folders/:folderId
- DELETE /api/v1/source-folders/:folderId
- PATCH /api/v1/sources/:sourceId/organization
- GET /api/v1/sources/:sourceId/delete-status
- GET /api/v1/sources/:sourceId
- POST /api/v1/sources/:sourceId/deletion-previews
- GET /api/v1/source-deletion-previews/:previewId/items
- DELETE /api/v1/sources/:sourceId
- POST /api/v1/source-deletions/:operationId/retry

### system-routes.ts
Owners: activityLog, backupRestore, evolution, needsAttention, sessionBootstrap, sessions, transaction
- POST /api/v1/session/open-ticket
- POST /api/v1/session/bootstrap
- GET /api/v1/session
- GET /api/v1/needs-attention
- POST /api/v1/needs-attention/dismiss
- POST /api/v1/backup/create
- GET /api/v1/backup/status
- POST /api/v1/backup/restore

### user-control-routes.ts
Owners: activityLog, agentGateway, cognitionVectorGeneration, configurationCatalog, diagnosticsReadModel, modelProfiles, needsAttention, synchronizeAgentCatalog, transaction, userControl
- POST /api/v1/user-control/locale
- POST /api/v1/user-control/onboarding/bookmark
- POST /api/v1/user-control/onboarding/complete
- POST /api/v1/user-control/onboarding/restart
- POST /api/v1/user-control/agents/preference
- GET /api/v1/configuration/catalog
- GET /api/v1/configuration/effective
- GET /api/v1/configuration/history
- POST /api/v1/configuration/changes
- POST /api/v1/configuration/reset
- GET /api/v1/model-profiles
- POST /api/v1/model-profiles/llm/reverify-approved
- GET /api/v1/vector-index
- POST /api/v1/vector-index/rebuild
- POST /api/v1/agents/reprobe
- POST /api/v1/user-control/agents/rebind

### workshop-routes.ts
Owners: cognition, cognitionWorkshopReadModel, commandRouter, judgmentStandards, readModelStatus
- POST /api/v1/cognition-commands
- GET /api/v1/cognition-command-receipts/:idempotencyKey
- GET /api/v1/cognition-operations
- GET /api/v1/cognition-operations/:operationId
- GET /api/v1/cognition-quality-findings
- GET /api/v1/cognitions/:cognitionId/organization
- GET /api/v1/cognition-organization-catalog
- PATCH /api/v1/topics/:topicId
- PATCH /api/v1/collections/:collectionId
- DELETE /api/v1/collections/:collectionId
- PUT /api/v1/collections/:parentCollectionId/children/:childCollectionId
- DELETE /api/v1/collections/:parentCollectionId/children/:childCollectionId
- POST /api/v1/cognitions/:cognitionId/topics
- PUT /api/v1/cognitions/:cognitionId/topics/:topicId
- DELETE /api/v1/cognitions/:cognitionId/topics/:topicId
- POST /api/v1/cognitions/:cognitionId/collections
- PUT /api/v1/cognitions/:cognitionId/collections/:collectionId
- DELETE /api/v1/cognitions/:cognitionId/collections/:collectionId
- PATCH /api/v1/cognitions/:cognitionId/delivery-exceptions/:agentRegistrationId
