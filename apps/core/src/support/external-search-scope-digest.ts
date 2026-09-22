import { createHash } from 'node:crypto';
import type { ExternalSearchScope } from '../modules/data-lifecycle/external-search-authorization.js';
import { canonicalJsonScj1 } from './canonical-json.js';

export function externalSearchScopeDigest(scope: ExternalSearchScope): string {
  return createHash('sha256').update(canonicalJsonScj1(scope)).digest('hex');
}
