import { z } from 'zod';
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
    controlCenterAddress: z.url(),
  })
  .strict();
export type ControlCenterSession = z.infer<typeof ControlCenterSessionSchema>;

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
