import { exactObject, invalid, numberValue, stringValue, validSha256 } from './portable-archive-semantic-base.js';

/** Validates portable attribution without restoring a live Web receipt or trust. */
export function parsePortableWebSourceProvenance(value: unknown): { contentSha256: string } {
  const body = exactObject(value, [
    'author',
    'canonicalUrl',
    'contentSha256',
    'expiresAtMs',
    'provenanceGroupKey',
    'publishedAtMs',
    'publisher',
    'retrievedAtMs',
  ]);
  const canonicalUrl = stringValue(body.canonicalUrl, 4096);
  let url: URL;
  try {
    url = new URL(canonicalUrl);
  } catch {
    invalid();
  }
  const retrievedAtMs = numberValue(body.retrievedAtMs);
  const expiresAtMs = numberValue(body.expiresAtMs);
  if (body.publishedAtMs !== null) numberValue(body.publishedAtMs);
  if (body.author !== null) stringValue(body.author, 512);
  if (body.publisher !== null) stringValue(body.publisher, 512);
  const contentSha256 = stringValue(body.contentSha256, 64);
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    expiresAtMs <= retrievedAtMs ||
    !validSha256(contentSha256) ||
    !validSha256(stringValue(body.provenanceGroupKey, 64))
  )
    invalid();
  return { contentSha256 };
}
