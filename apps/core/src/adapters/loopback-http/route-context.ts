import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ApplicationExclusiveAdmission } from '../../support/request-quiescence.js';
import type { ControlCenterServerOptions } from './server-dependencies.js';

export type SendError = (reply: FastifyReply, statusCode: number, code: string, details?: Record<string, unknown>) => FastifyReply;

/** Shared HTTP mechanics only; every route still calls its domain owner directly. */
export interface ControlCenterRouteContext {
  app: FastifyInstance;
  options: ControlCenterServerOptions;
  canonicalAddress: string;
  webSessionToken(request: FastifyRequest): string | undefined;
  sessionPayload(session: { sessionId: string; csrfToken: string }): unknown;
  requireWebSession(request: FastifyRequest, reply: FastifyReply): boolean;
  requestSignal(request: FastifyRequest): AbortSignal;
  requestBodyReceived(request: FastifyRequest): void;
  runMutationExclusive(requestId: string, operation: () => Promise<void>): Promise<void>;
  runRestoreExclusive<T>(requestId: string, operation: (admission: ApplicationExclusiveAdmission) => Promise<T>): Promise<T>;
  sendError: SendError;
}

type RouteMechanic = Exclude<keyof ControlCenterRouteContext, 'app' | 'options' | 'sendError'>;

/** Compile-time owner fence for one vertical; the server may still pass its richer composition. */
export type VerticalRouteContext<Owner extends keyof ControlCenterServerOptions, Mechanic extends RouteMechanic = never> = Pick<
  ControlCenterRouteContext,
  'app' | 'sendError' | Mechanic
> & {
  options: Pick<ControlCenterServerOptions, Owner>;
};
