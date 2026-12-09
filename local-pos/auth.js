import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { signSessionToken, verifySessionToken } from './crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEV_CREDS_PATH = path.resolve(__dirname, '..', '.dev-sync-credentials.json');

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const ARGON2_MEMORY_KIB = 65536;
const ARGON2_PASSES = 3;
const ARGON2_PARALLELISM = 1;
const HASH_TAG_LEN = 32;

const revokedJtis = new Set();

/**
 * Hash a POS PIN or password using Argon2id (PHC format) with a unique 16-byte salt.
 * Falls back to scrypt (PHC format) only if running on an older Node runtime without crypto.argon2Sync.
 */
export function hashSecret(secret) {
  if (typeof secret !== 'string' && typeof secret !== 'number') {
    throw new Error('Secret must be a string or number');
  }
  const secretStr = String(secret);
  if (secretStr.length === 0) {
    throw new Error('Secret must not be empty');
  }

  const salt = crypto.randomBytes(16);

  if (typeof crypto.argon2Sync === 'function') {
    const hash = crypto.argon2Sync('argon2id', {
      message: secretStr,
      nonce: salt,
      memory: ARGON2_MEMORY_KIB,
      passes: ARGON2_PASSES,
      parallelism: ARGON2_PARALLELISM,
      tagLength: HASH_TAG_LEN
    });
    return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${salt.toString('base64')}$${hash.toString('base64')}`;
  }

  const hash = crypto.scryptSync(secretStr, salt, HASH_TAG_LEN, {
    N: 16384,
    r: 8,
    p: 1
  });
  return `$scrypt$N=16384,r=8,p=1$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/**
 * Verify a PIN or password against an Argon2id or scrypt PHC hash using constant-time comparison.
 * Explicitly rejects plaintext, MD5, SHA-1, or malformed hash strings.
 */
export function verifySecret(secret, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash.startsWith('$')) {
    return false;
  }
  const secretStr = String(secret ?? '');
  if (secretStr.length === 0) return false;

  const parts = storedHash.split('$');
  // parts[0] is ''
  if (parts[1] === 'argon2id' && parts.length === 6) {
    if (typeof crypto.argon2Sync !== 'function') return false;
    const paramPairs = Object.fromEntries(
      parts[3].split(',').map((kv) => {
        const [k, v] = kv.split('=');
        return [k, parseInt(v, 10)];
      })
    );
    const memory = paramPairs.m;
    const passes = paramPairs.t;
    const parallelism = paramPairs.p;
    if (!Number.isInteger(memory) || !Number.isInteger(passes) || !Number.isInteger(parallelism)) {
      return false;
    }
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (salt.length < 8 || expected.length < 16) return false;

    const computed = crypto.argon2Sync('argon2id', {
      message: secretStr,
      nonce: salt,
      memory,
      passes,
      parallelism,
      tagLength: expected.length
    });
    return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
  }

  if (parts[1] === 'scrypt' && parts.length === 5) {
    const paramPairs = Object.fromEntries(
      parts[2].split(',').map((kv) => {
        const [k, v] = kv.split('=');
        return [k, parseInt(v, 10)];
      })
    );
    const N = paramPairs.N;
    const r = paramPairs.r;
    const p = paramPairs.p;
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) {
      return false;
    }
    const salt = Buffer.from(parts[3], 'base64');
    const expected = Buffer.from(parts[4], 'base64');
    if (salt.length < 8 || expected.length < 16) return false;

    const computed = crypto.scryptSync(secretStr, salt, expected.length, { N, r, p });
    return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
  }

  return false;
}

/**
 * Dev/test-only credential bootstrapper. Stores random per-workspace dev credentials in a
 * gitignored file with 0o600 permissions so zero static secrets exist in source files.
 */
export function bootstrapDevCredentials() {
  if (process.env.NODE_ENV === 'production') {
    return null;
  }

  if (fs.existsSync(DEV_CREDS_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(DEV_CREDS_PATH, 'utf8'));
      if (parsed && parsed.registerApiKey && parsed.syncHmacSecret && parsed.adminApiKey) {
        try {
          fs.chmodSync(DEV_CREDS_PATH, 0o600);
        } catch (_) {}
        return parsed;
      }
    } catch (_) {
      // Regenerate if unreadable
    }
  }

  const creds = {
    tenantId: 'tenant-default',
    storeId: 'store-01',
    registerId: 'REG-01',
    registerApiKey: crypto.randomBytes(32).toString('hex'),
    syncHmacSecret: crypto.randomBytes(32).toString('hex'),
    adminApiKey: crypto.randomBytes(32).toString('hex'),
    posManagerPin: String(crypto.randomInt(100000, 999999)),
    posCashierPin: String(crypto.randomInt(100000, 999999))
  };

  fs.writeFileSync(DEV_CREDS_PATH, JSON.stringify(creds, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600
  });
  try {
    fs.chmodSync(DEV_CREDS_PATH, 0o600);
  } catch (_) {}

  return creds;
}

export function issueOperatorToken(operator) {
  const now = Date.now();
  const payload = {
    sub: operator.username,
    operatorId: operator.id,
    role: operator.role,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + SESSION_TTL_MS
  };
  return signSessionToken(payload);
}

export function revokeOperatorToken(jti) {
  if (jti) revokedJtis.add(jti);
}

export function authenticatePosOperator(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const token = authHeader.slice(7).trim();
  const payload = verifySessionToken(token);
  if (!payload || !payload.jti || revokedJtis.has(payload.jti)) {
    return res.status(401).json({ error: 'Invalid or expired POS session' });
  }

  req.operator = payload;
  next();
}

export function requireManager(req, res, next) {
  if (!req.operator || req.operator.role !== 'manager') {
    return res.status(403).json({ error: 'Manager privileges required' });
  }
  next();
}
