import { z } from 'zod';
import { AgentListEntrySchema } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import { DataUsePermissionViewSchema } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  ProjectStateSchema,
  UserControlStateSchema,
} from '../../modules/user-control/user-control-contract.js';

export const ControlCenterSessionSchema = z
  .object({
    sessionId: z.string().min(1),
    csrfToken: z.string().min(1),
    userControl: UserControlStateSchema,
    projects: z.array(ProjectStateSchema),
    dataUses: z.array(DataUsePermissionViewSchema),
    agents: z.array(AgentListEntrySchema),
    controlCenterAddress: z.url(),
  })
  .strict();
export type ControlCenterSession = z.infer<typeof ControlCenterSessionSchema>;

export const AgentsCommandResponseSchema = z
  .object({ agents: z.array(AgentListEntrySchema) })
  .strict();
export type AgentsCommandResponse = z.infer<typeof AgentsCommandResponseSchema>;

export const ControlCenterOpenTicketResponseSchema = z
  .object({ openUrl: z.url() })
  .strict();
export type ControlCenterOpenTicketResponse = z.infer<
  typeof ControlCenterOpenTicketResponseSchema
>;

/** Error envelope produced by the loopback API's sendError helper. */
export const ControlCenterErrorSchema = z
  .object({ error: z.object({ code: z.string().min(1) }).strict() })
  .strict();
