import { z } from 'zod';
import type { AgentConnectorCapabilityRequest } from '@sapilume/contracts/agent-connector-contract';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { CreateProblem, ProblemSourceRef } from '../cognition/problem-thread.js';
import type { AcceptCapabilityTask } from '../action/action-contract.js';

export const NativeCapabilityIdentitySchema = z
  .object({
    userId: z.string().min(1),
    callerKey: z.string().min(1).max(128),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    runId: z.string().min(1),
    sessionGeneration: z.number().int().positive(),
    restoreEpoch: z.number().int().nonnegative(),
    bindingDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    permissionGeneration: z.number().int().nonnegative(),
    captureGeneration: z.number().int().nonnegative(),
    captureRequired: z.boolean(),
    deletionGeneration: z.number().int().nonnegative(),
  })
  .strict();
export type NativeCapabilityIdentity = z.infer<typeof NativeCapabilityIdentitySchema>;
export interface NativeCapabilityRequest {
  readonly identity: NativeCapabilityIdentity;
  readonly request: Extract<AgentConnectorCapabilityRequest, { tool: 'RUN' | 'OBSERVATION' }>;
  readonly payloadDigest: string;
  readonly revision: number;
  readonly state: 'WAITING_SOURCE' | 'ACCEPTED' | 'INVALIDATED';
  readonly executionId: string | null;
  readonly reasonCode: string | null;
  readonly expiresAtMs: number;
}

export interface AgentCapabilityRequestStore {
  find(callerKey: string, requestId: string): NativeCapabilityRequest | null;
  insert(identity: NativeCapabilityIdentity, request: NativeCapabilityRequest['request'], payloadDigest: string, nowMs: number): NativeCapabilityRequest;
  bind(request: NativeCapabilityRequest, executionId: string): void;
  invalidate(request: NativeCapabilityRequest, code: string): void;
  wake(): void;
  recover(nowMs: number): number;
  claim(nowMs: number, limit: number): readonly OwnerWorkClaim[];
  claimed(claim: OwnerWorkClaim): NativeCapabilityRequest | null;
  defer(claim: OwnerWorkClaim, dueAtMs: number): void;
  renew(claim: OwnerWorkClaim, untilMs: number): boolean;
}

export interface NativeCapabilityAdmissionPort {
  createProblem(callerKey: string, input: CreateProblem, goal: ProblemSourceRef): { readonly problemId: string };
  acceptTask(callerKey: string, input: AcceptCapabilityTask, native: { readonly runId: string; readonly requestId: string }): { readonly executionId: string };
}
