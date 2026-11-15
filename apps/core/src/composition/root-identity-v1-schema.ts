import { z } from 'zod';

export const RootIdentityV1Schema = z
  .object({
    schema: z.literal('ROOT_IDENTITY_V1'),
    platform: z.enum(['darwin', 'win32']),
    canonicalPathSha256: z.string().regex(/^[0-9a-f]{64}$/u),
    deviceIdDecimal: z.string().regex(/^[1-9][0-9]*$/u),
    inodeDecimal: z.string().regex(/^[1-9][0-9]*$/u),
  })
  .strict()
  .readonly();
