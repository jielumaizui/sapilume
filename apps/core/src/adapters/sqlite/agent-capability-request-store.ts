import { randomUUID } from 'node:crypto';
import { AgentConnectorCapabilityRequestSchema } from '@sapilume/contracts/agent-connector-contract';
import {
  NativeCapabilityIdentitySchema,
  type NativeCapabilityIdentity,
  type NativeCapabilityRequest,
  type AgentCapabilityRequestStore,
} from '../../modules/agent-runtime/agent-capability-request.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { SqliteDatabase } from './database.js';

interface RequestRow {
  caller_key: string;
  request_id: string;
  identity_json: string;
  request_json: string;
  payload_digest: string;
  revision: number;
  state: NativeCapabilityRequest['state'];
  execution_id: string | null;
  reason_code: string | null;
  expires_at_ms: number;
  claim_token: string | null;
  lease_until_ms: number | null;
}
const OWNER = 'AGENT_CAPABILITY_REQUESTS';
function decode(row: RequestRow): NativeCapabilityRequest {
  const request = AgentConnectorCapabilityRequestSchema.parse(JSON.parse(row.request_json));
  if (request.tool !== 'RUN' && request.tool !== 'OBSERVATION') throw new Error('CAPABILITY_REQUEST_RECORD_INVALID');
  return {
    identity: NativeCapabilityIdentitySchema.parse(JSON.parse(row.identity_json)),
    request,
    payloadDigest: row.payload_digest,
    revision: row.revision,
    state: row.state,
    executionId: row.execution_id,
    reasonCode: row.reason_code,
    expiresAtMs: row.expires_at_ms,
  };
}

/** AgentRuntime keeps request identity only; Action owns every execution fact. */
export class SqliteAgentCapabilityRequestStore implements AgentCapabilityRequestStore {
  constructor(private readonly db: SqliteDatabase) {}
  find(callerKey: string, requestId: string): NativeCapabilityRequest | null {
    const row = this.db.get<RequestRow>('SELECT * FROM ar_capability_tool_requests WHERE caller_key = ? AND request_id = ?', callerKey, requestId);
    return row === undefined ? null : decode(row);
  }
  insert(identity: NativeCapabilityIdentity, request: NativeCapabilityRequest['request'], payloadDigest: string, nowMs: number): NativeCapabilityRequest {
    const count = this.db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM ar_capability_tool_requests WHERE state = 'WAITING_SOURCE' AND caller_key = ?",
      identity.callerKey,
    )!.count;
    if (count >= 100) throw new Error('CAPABILITY_PENDING_CAPACITY');
    this.db.run(
      `INSERT INTO ar_capability_tool_requests (caller_key, request_id, user_id, run_id, identity_json, request_json,
      payload_digest, binding_digest, restore_epoch, permission_generation, deletion_generation, revision, state, created_at_ms, expires_at_ms, due_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'WAITING_SOURCE', ?, ?, ?)`,
      identity.callerKey,
      request.requestId,
      identity.userId,
      identity.runId,
      canonicalJsonScj1(identity),
      canonicalJsonScj1(request),
      payloadDigest,
      identity.bindingDigest,
      identity.restoreEpoch,
      identity.permissionGeneration,
      identity.deletionGeneration,
      nowMs,
      nowMs + 300_000,
      nowMs,
    );
    return this.find(identity.callerKey, request.requestId)!;
  }
  bind(request: NativeCapabilityRequest, executionId: string): void {
    const changed = this.db.run(
      `UPDATE ar_capability_tool_requests SET state = 'ACCEPTED', execution_id = ?, revision = revision + 1,
      claim_token = NULL, lease_until_ms = NULL WHERE caller_key = ? AND request_id = ? AND state = 'WAITING_SOURCE' AND revision = ?`,
      executionId,
      request.identity.callerKey,
      request.request.requestId,
      request.revision,
    ).changes;
    if (changed !== 1) throw new Error('CAPABILITY_REQUEST_REVISION_CONFLICT');
  }
  invalidate(request: NativeCapabilityRequest, code: string): void {
    this.db.run(
      `UPDATE ar_capability_tool_requests SET state = 'INVALIDATED', reason_code = ?, revision = revision + 1,
      claim_token = NULL, lease_until_ms = NULL WHERE caller_key = ? AND request_id = ? AND state = 'WAITING_SOURCE' AND revision = ?`,
      code,
      request.identity.callerKey,
      request.request.requestId,
      request.revision,
    );
  }
  wake(): void {
    this.db.run("UPDATE ar_capability_tool_requests SET due_at_ms = ? WHERE state = 'WAITING_SOURCE' AND claim_token IS NULL", Date.now());
  }
  recover(nowMs: number): number {
    return this.db.run(
      `UPDATE ar_capability_tool_requests SET claim_token = NULL, lease_until_ms = NULL, due_at_ms = ?
      WHERE state = 'WAITING_SOURCE' AND claim_token IS NOT NULL AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
  }
  claim(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.db.transaction(() => {
      const rows = this.db.all<RequestRow>(
        `SELECT * FROM ar_capability_tool_requests WHERE state = 'WAITING_SOURCE' AND claim_token IS NULL
        AND due_at_ms <= ? ORDER BY due_at_ms, caller_key, request_id LIMIT ?`,
        nowMs,
        Math.min(limit, 25),
      );
      return rows.map((row) => {
        const claimToken = randomUUID(),
          leaseUntilMs = nowMs + 10_000;
        this.db.run(
          'UPDATE ar_capability_tool_requests SET claim_token = ?, lease_until_ms = ? WHERE caller_key = ? AND request_id = ?',
          claimToken,
          leaseUntilMs,
          row.caller_key,
          row.request_id,
        );
        return { ownerId: OWNER, workId: canonicalJsonScj1([row.caller_key, row.request_id]), claimToken, leaseUntilMs, deadlineMs: leaseUntilMs };
      });
    });
  }
  claimed(claim: OwnerWorkClaim): NativeCapabilityRequest | null {
    if (claim.ownerId !== OWNER) return null;
    const [caller, requestId] = JSON.parse(claim.workId) as [string, string];
    const row = this.db.get<RequestRow>(
      "SELECT * FROM ar_capability_tool_requests WHERE caller_key = ? AND request_id = ? AND claim_token = ? AND state = 'WAITING_SOURCE'",
      caller,
      requestId,
      claim.claimToken,
    );
    return row === undefined ? null : decode(row);
  }
  defer(claim: OwnerWorkClaim, dueAtMs: number): void {
    const request = this.claimed(claim);
    if (request !== null)
      this.db.run(
        `UPDATE ar_capability_tool_requests SET claim_token = NULL, lease_until_ms = NULL, due_at_ms = ?
         WHERE caller_key = ? AND request_id = ? AND claim_token = ?`,
        dueAtMs,
        request.identity.callerKey,
        request.request.requestId,
        claim.claimToken,
      );
  }
  renew(claim: OwnerWorkClaim, untilMs: number): boolean {
    const request = this.claimed(claim);
    return (
      request !== null &&
      this.db.run(
        'UPDATE ar_capability_tool_requests SET lease_until_ms = ? WHERE caller_key = ? AND request_id = ? AND claim_token = ?',
        untilMs,
        request.identity.callerKey,
        request.request.requestId,
        claim.claimToken,
      ).changes === 1
    );
  }
}
