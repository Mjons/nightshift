// Password hashing with node:crypto scrypt. No dependency, and the stored string
// carries its own parameters so they can be raised later without breaking old hashes.
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;
// Room for N=16384, r=8 plus headroom; Node's default maxmem is too tight for larger N.
const MAXMEM = 64 * 1024 * 1024;

/** -> 'scrypt$N$r$p$salt$hash' (salt and hash base64url). */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return ['scrypt', N, R, P, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64url');
  const params = { N: Number(n), r: Number(r), p: Number(p), maxmem: MAXMEM };
  if (!Number.isInteger(params.N) || !Number.isInteger(params.r) || !Number.isInteger(params.p)) return false;
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64url'), expected.length, params);
  // Equal length is guaranteed by deriving expected.length bytes; timingSafeEqual still needs the check.
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
