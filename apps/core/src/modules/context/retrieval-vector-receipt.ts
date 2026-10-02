import { z } from 'zod';
import { ModelInputPermissionSchema } from '../data-lifecycle/model-input-permission.js';
import { canonicalJson } from '../../support/canonical-json.js';
import type { RetrievalVectorReceipt } from './context-contract.js';

export const RetrievalVectorReceiptSchema = z
  .object({
    generationId: z.string().min(1),
    profileId: z.string().min(1),
    profileGeneration: z.number().int().positive(),
    modelId: z.string().min(1),
    dimension: z.number().int().min(1).max(16_384),
    destinationFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    capabilityFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    indexPermissionId: z.string().min(1),
    indexPermissionGeneration: z.number().int().positive(),
    queryPermissionId: z.string().min(1),
    queryPermissionGeneration: z.number().int().positive(),
    inputPermissions: z.array(ModelInputPermissionSchema).min(1).max(256).optional(),
  })
  .strict();

export function canonicalRetrievalVectorReceiptJson(receipt: RetrievalVectorReceipt): string {
  return canonicalJson(RetrievalVectorReceiptSchema.parse(receipt));
}

export function parseRetrievalVectorReceiptJson(value: string): RetrievalVectorReceipt {
  return RetrievalVectorReceiptSchema.parse(JSON.parse(value));
}
