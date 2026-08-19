export const MEBIBYTE = 1024 * 1024;
export const ONE_GIB = 1024 * MEBIBYTE;
export const EIGHT_GIB = 8 * ONE_GIB;
export const PORTABLE_SCRYPT_CANDIDATE = Object.freeze({
  N: 131072,
  r: 8,
  p: 1,
  dkLen: 32,
  maxmem: 256 * MEBIBYTE,
});
