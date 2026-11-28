// Keyring encryption at rest. A grant's credential is stored only as AES-256-GCM ciphertext under
// KEYRING_KEY, so a copy of the database alone does not hand out the status-only login.
// Format: v1:<iv hex>:<tag hex>:<data hex>, with a fresh 12-byte IV for every encryption.
// GCM's tag makes any change to the stored text (or a wrong key) fail to decrypt: fail closed.
// Nothing here ever logs or returns plaintext or ciphertext in an error message.
import crypto from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_HEX = /^[0-9a-f]{64}$/i;
const HEX = /^(?:[0-9a-f]{2})+$/i;

export class KeyringError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KeyringError';
  }
}

/** The 32-byte key from KEYRING_KEY (or `hex` when given). Anything but 64 hex characters is refused. */
export function keyringKey(hex = process.env.KEYRING_KEY) {
  if (typeof hex !== 'string' || !KEY_HEX.test(hex.trim())) {
    throw new KeyringError('KEYRING_KEY must be 64 hex characters. Restart Nightshift so the upgrade step can create one.');
  }
  return Buffer.from(hex.trim(), 'hex');
}

/** Encrypts a string. -> 'v1:<iv>:<tag>:<data>' */
export function encryptSecret(plaintext, keyHex) {
  if (typeof plaintext !== 'string' || !plaintext) throw new KeyringError('Nothing to encrypt.');
  const key = keyringKey(keyHex);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('hex'), tag.toString('hex'), data.toString('hex')].join(':');
}

/** Decrypts what encryptSecret made. Throws a KeyringError on any malformed, tampered or wrong-key input. */
export function decryptSecret(blob, keyHex) {
  const refuse = () => new KeyringError('The stored grant could not be read. Approve access again.');
  if (typeof blob !== 'string') throw refuse();
  const parts = blob.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) throw refuse();
  const [, ivHex, tagHex, dataHex] = parts;
  if (!HEX.test(ivHex) || !HEX.test(tagHex) || !HEX.test(dataHex)) throw refuse();
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw refuse();
  const key = keyringKey(keyHex);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    // OpenSSL's message says nothing useful to the owner; the cause is always "not ours or changed".
    throw refuse();
  }
}
