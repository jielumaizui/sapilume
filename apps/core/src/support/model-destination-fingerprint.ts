import { createHash } from 'node:crypto';
import {
  canonicalModelDestinationJson,
  type ModelDestinationPolicy,
} from '../modules/user-control/user-control-contract.js';

/** Stable server-side identity for a frozen model destination policy. */
export function modelDestinationFingerprint(destination: ModelDestinationPolicy): string {
  return `sha256:${createHash('sha256')
    .update(canonicalModelDestinationJson(destination), 'utf8')
    .digest('hex')}`;
}
