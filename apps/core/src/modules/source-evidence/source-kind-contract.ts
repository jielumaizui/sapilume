import { z } from 'zod';

export const SourceKindSchema = z.enum(['AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT']);
export type SourceKind = z.infer<typeof SourceKindSchema>;
