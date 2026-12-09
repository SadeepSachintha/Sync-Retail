import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const MASTER_KEY_FILE = path.join(DATA_DIR, '.pos_master.key');
const KEY_SALT_FILE = path.join(DATA_DIR, '.pos_key_salt');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit recommended nonce for GCM
const AUTH_TAG_LENGTH = 16; // 128-bit authentication tag
const MIN_SECRET_LENGTH = 32;

const WEAK_KEY_PATTERNS = new Set([
  'sync_retail_secret_pos_key_2026',
  'changeme',
  'change_me',
  'secret',
  'password',
  'default',
  '12345678901234567890123456789012',
  'change_me_generate_with_openssl_rand_hex_32'
]);

export class IntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IntegrityError';
  }
}

function assertStrongKeyMaterial(rawKey, sourceName) {
  if (typeof rawKey !== 'string' || rawKey.trim() === '') {
    throw new Error(`[CRYPTO] Empty key material from ${sourceName}`);
  }
  const normalized = rawKey.trim();
  const lower = normalized.toLowerCase();
  if (
    WEAK_KEY_PATTERNS.has(lower) ||
    lower.includes('change_me') ||
    lower.includes('sync_retail_secret')
  ) {
    throw new Error(`[CRYPTO] Refusing weak/placeholder key material from ${sourceName}`);
  }
  if (normalized.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `[CRYPTO] Key material from ${sourceName} must be at least ${MIN_SECRET_LENGTH} characters`
    );
  }
  return normalized;
}

function readOrCreateFileSecret(filePath, byteLength) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
  if (fs.existsSync(filePath)) {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (/^[a-fA-F0-9]+$/.test(content) && content.length === byteLength * 2) {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch (_) {}
      return Buffer.from(content, 'hex');
    }
    throw new Error(`[CRYPTO] Corrupted key/salt material in ${path.basename(filePath)}`);
  }

  const generated = crypto.randomBytes(byteLength);
  fs.writeFileSync(filePath, generated.toString('hex') + '\n', {
    encoding: 'utf8',
    mode: 0o600
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (_) {}
  return generated;
}

function loadSalt(env) {
  if (env.LOCAL_DB_SALT && /^[a-fA-F0-9]{32,128}$/.test(env.LOCAL_DB_SALT.trim())) {
    return Buffer.from(env.LOCAL_DB_SALT.trim(), 'hex');
  }
  if (env.NODE_ENV === 'test') {
    return crypto.randomBytes(32);
  }
  return readOrCreateFileSecret(KEY_SALT_FILE, 32);
}

function readFromOsKeychain(registerId) {
  const account = registerId || 'REG-01';
  if (process.platform === 'darwin') {
    const out = execFileSync(
      'security',
      ['find-generic-password', '-s', 'sync-retail-pos', '-a', account, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return out.trim();
  }
  if (process.platform === 'linux') {
    const out = execFileSync(
      'secret-tool',
      ['lookup', 'service', 'sync-retail-pos', 'register', account],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return out.trim();
  }
  throw new Error(`[CRYPTO] OS keychain lookup not supported on platform ${process.platform}`);
}

/**
 * Resolve the 32-byte master key and per-terminal salt without any hardcoded fallback secret.
 */
export function resolveMasterKey(options = {}) {
  const env = options.env || process.env;
  const nodeEnv = env.NODE_ENV || 'development';
  const registerId = env.REGISTER_ID || 'REG-01';
  const keySourcePref = env.LOCAL_DB_KEY_SOURCE || '';
  const salt = options.salt || loadSalt(env);

  let rawSecret = null;
  let source = null;

  // 1. OS Keychain lookup when explicitly configured
  if (keySourcePref === 'keychain') {
    const keychainReader = options.readKeychain || readFromOsKeychain;
    rawSecret = assertStrongKeyMaterial(keychainReader(registerId), 'OS Keychain');
    source = 'os-keychain';
  } else if (env.LOCAL_DB_KEY !== undefined && env.LOCAL_DB_KEY !== '') {
    // 2. Environment secret (validated)
    rawSecret = assertStrongKeyMaterial(env.LOCAL_DB_KEY, 'LOCAL_DB_KEY');
    source = 'env:LOCAL_DB_KEY';
  }

  let masterKey;
  if (rawSecret !== null) {
    if (/^[a-fA-F0-9]{64}$/.test(rawSecret)) {
      masterKey = Buffer.from(rawSecret, 'hex');
    } else {
      masterKey = crypto.scryptSync(rawSecret, salt, 32, { N: 16384, r: 8, p: 1 });
    }
    return { masterKey, salt, source };
  }

  // 3. Fail closed in production
  if (nodeEnv === 'production') {
    throw new Error(
      '[CRYPTO] FATAL: LOCAL_DB_KEY (or LOCAL_DB_KEY_SOURCE=keychain) is required in production'
    );
  }

  // 4. Test/Dev ephemeral or locally generated key file (0o600) — never a hardcoded string
  if (nodeEnv === 'test') {
    masterKey = crypto.randomBytes(32);
    source = 'ephemeral-test-random';
  } else {
    masterKey = readOrCreateFileSecret(MASTER_KEY_FILE, 32);
    source = 'local-dev-keyfile';
  }

  return { masterKey, salt, source };
}

const { masterKey: MASTER_KEY, salt: TERMINAL_SALT, source: KEY_SOURCE } = resolveMasterKey();

function deriveSubkey(info) {
  return Buffer.from(
    crypto.hkdfSync('sha256', MASTER_KEY, TERMINAL_SALT, Buffer.from(info, 'utf8'), 32)
  );
}

const DB_ENC_KEY = deriveSubkey('sync-retail:db-enc:v2');
const AUDIT_MAC_KEY = deriveSubkey('sync-retail:audit-mac:v1');
const SESSION_KEY = deriveSubkey('sync-retail:pos-session:v1');

export function getKeySourceInfo() {
  return {
    algorithm: ALGORITHM,
    keySource: KEY_SOURCE,
    ivLengthBytes: IV_LENGTH,
    authTagLengthBytes: AUTH_TAG_LENGTH
  };
}

/**
 * Encrypt a value into authenticated v2:ivHex:authTagHex:ciphertextHex using AES-256-GCM.
 */
export function encrypt(value, aad = '') {
  if (value === null || value === undefined) return value;
  const plaintext = value.toString();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, DB_ENC_KEY, iv, {
    authTagLength: AUTH_TAG_LENGTH
  });

  if (aad !== undefined && aad !== null && String(aad).length > 0) {
    cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  }

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `v2:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt and authenticate a v2:ivHex:authTagHex:ciphertextHex value.
 * Throws IntegrityError on any tampering, plaintext injection, or AAD mismatch.
 */
export function decrypt(value, aad = '') {
  if (value === null || value === undefined) return value;
  const encoded = value.toString();

  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v2') {
    throw new IntegrityError('Encrypted value missing authenticated v2 envelope');
  }

  const [, ivHex, tagHex, cipherHex] = parts;
  if (
    !/^[a-fA-F0-9]+$/.test(ivHex) ||
    ivHex.length !== IV_LENGTH * 2 ||
    !/^[a-fA-F0-9]+$/.test(tagHex) ||
    tagHex.length !== AUTH_TAG_LENGTH * 2 ||
    (cipherHex.length > 0 && (!/^[a-fA-F0-9]+$/.test(cipherHex) || cipherHex.length % 2 !== 0))
  ) {
    throw new IntegrityError('Malformed AES-256-GCM ciphertext envelope');
  }

  try {
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(tagHex, 'hex');
    const ciphertext = Buffer.from(cipherHex, 'hex');

    const decipher = crypto.createDecipheriv(ALGORITHM, DB_ENC_KEY, iv, {
      authTagLength: AUTH_TAG_LENGTH
    });
    if (aad !== undefined && aad !== null && String(aad).length > 0) {
      decipher.setAAD(Buffer.from(String(aad), 'utf8'));
    }
    decipher.setAuthTag(authTag);

    const decryptedBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const decrypted = decryptedBuf.toString('utf8');

    const num = Number(decrypted);
    return Number.isNaN(num) || decrypted.trim() === '' ? decrypted : num;
  } catch (err) {
    throw new IntegrityError(`AES-256-GCM authentication failed: ${err.message}`);
  }
}

/**
 * Compute HMAC-SHA256 over an audit log entry digest using the HKDF-derived audit key.
 */
export function computeAuditHmac(hexDigest) {
  return crypto
    .createHmac('sha256', AUDIT_MAC_KEY)
    .update(String(hexDigest), 'utf8')
    .digest('hex');
}

/**
 * Constant-time verification of an audit log entry HMAC.
 */
export function verifyAuditHmac(hexDigest, macHex) {
  if (typeof macHex !== 'string' || !/^[a-fA-F0-9]{64}$/.test(macHex)) {
    return false;
  }
  const expected = Buffer.from(computeAuditHmac(hexDigest), 'hex');
  const provided = Buffer.from(macHex, 'hex');
  if (expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(expected, provided);
}

/**
 * Sign a POS operator session token (header.payload.signature) using HKDF session key.
 */
export function signSessionToken(payloadObj) {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'POS-SESSION' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto
    .createHmac('sha256', SESSION_KEY)
    .update(signingInput, 'utf8')
    .digest('base64url');
  return `${signingInput}.${sigB64}`;
}

/**
 * Verify and decode a POS operator session token. Returns payload or null.
 */
export function verifySessionToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_KEY)
    .update(signingInput, 'utf8')
    .digest();

  let providedSig;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }

  if (expectedSig.length !== providedSig.length || !crypto.timingSafeEqual(expectedSig, providedSig)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.exp !== 'number' || Date.now() >= payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}
