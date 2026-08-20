import { createPrivateKey, type KeyObject } from 'node:crypto';

/** PUBLIC_TEST_VECTOR_NOT_A_TRUST_KEY: deterministic Ed25519 seed for byte-vector interoperability only. */
const PUBLIC_TEST_VECTOR_NOT_A_TRUST_KEY = '5a35fbf0ad5c30e6d5f737f857ef5f78466c6ea53bf54f12b1e119523c67bd2a';

export function sapkgPublicReferencePrivateKey(): KeyObject {
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  return createPrivateKey({
    key: Buffer.concat([prefix, Buffer.from(PUBLIC_TEST_VECTOR_NOT_A_TRUST_KEY, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
}
