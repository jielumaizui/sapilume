import { z } from 'zod';

// Authored fields accepted by Sapilume's existing local marketplace contract.
export const codexMarketplaceConfigurationSchema = z
  .object({
    source_type: z.literal('local').optional(),
    source: z.string().optional(),
    last_updated: z.string().optional(),
  })
  .strict();

export type CodexMarketplaceConfiguration = z.infer<typeof codexMarketplaceConfigurationSchema>;
export type CodexMarketplaceConfigurationRestorer = (codexHome: string, value: CodexMarketplaceConfiguration) => Promise<void>;
