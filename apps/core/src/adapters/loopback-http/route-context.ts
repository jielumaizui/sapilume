import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ControlCenterServerOptions } from './server-dependencies.js';

export type SendError = (
  reply: FastifyReply,
  statusCode: number,
  code: string,
  details?: Record<string, unknown>,
) => FastifyReply;

/** Shared HTTP mechanics only; every route still calls its domain owner directly. */
export interface ControlCenterRouteContext {
  app: FastifyInstance;
  options: ControlCenterServerOptions;
  canonicalAddress: string;
  webSessionToken(request: FastifyRequest): string | undefined;
  sessionPayload(session: { sessionId: string; csrfToken: string }): unknown;
  requireWebSession(request: FastifyRequest, reply: FastifyReply): boolean;
  requireProject(projectId: string, reply: FastifyReply): boolean;
  runRestoreExclusive<T>(requestId: string, operation: () => Promise<T>): Promise<T>;
  createRestoreReceipt(): string;
  registerRestoreReceipt(sessionId: string, receipt: string): void;
  consumeRestoreReceipt(sessionId: string, receipt: string): boolean;
  sendError: SendError;
}

type RouteMechanic = Exclude<keyof ControlCenterRouteContext, 'app' | 'options' | 'sendError'>;

/** Compile-time owner fence for one vertical; the server may still pass its richer composition. */
export type VerticalRouteContext<
  Owner extends keyof ControlCenterServerOptions,
  Mechanic extends RouteMechanic = never,
> = Pick<ControlCenterRouteContext, 'app' | 'sendError' | Mechanic> & {
  options: Pick<ControlCenterServerOptions, Owner>;
};
