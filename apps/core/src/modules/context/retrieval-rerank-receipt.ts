import { z } from 'zod';
import { ModelInputPermissionSchema } from '../data-lifecycle/model-input-permission.js';
import { canonicalJson } from '../../support/canonical-json.js';
import type { RetrievalRerankReceipt } from './context-contract.js';

export const RetrievalRerankReceiptSchema = z
  .object({
    profileId: z.string().min(1),
    profileGeneration: z.number().int().positive(),
    permissionId: z.string().min(1),
    permissionGeneration: z.number().int().positive(),
    inputPermissions: z.array(ModelInputPermissionSchema).min(1).max(256).optional(),
    destinationFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    capabilityFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    candidateDigest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export function canonicalRetrievalRerankReceiptJson(receipt: RetrievalRerankReceipt): string {
  const value = RetrievalRerankReceiptSchema.parse(receipt);
  return canonicalJson(value);
}

export function parseRetrievalRerankReceiptJson(value: string): RetrievalRerankReceipt {
  return RetrievalRerankReceiptSchema.parse(JSON.parse(value));
}
