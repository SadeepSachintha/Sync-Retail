import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { query, useSqlite } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEV_CREDS_PATH = path.resolve(__dirname, '..', '.dev-sync-credentials.json');

const TIMESTAMP_SKEW_MS = 5 * 60 * 1000;
const NONCE_PATTERN = /^[a-fA-F0-9_-]{16,128}$/;

let configuredAdminKey = null;
let configuredAdminTenantId = 'tenant-default';
let configuredAdminStoreId = 'store-01';

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function constantTimeHashEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function loadOrCreateDevCredentials() {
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
      // Regenerate below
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

async function upsertTerminal({ registerId, tenantId, storeId, apiKey, hmacSecret }) {
  const tokenHash = sha256Hex(apiKey);
  const now = new Date().toISOString();
  const activeVal = useSqlite ? 1 : true;

  await query(
    `INSERT INTO terminals (register_id, tenant_id, store_id, token_hash, hmac_secret, active, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (register_id) DO UPDATE SET
       tenant_id = EXCLUDED.tenant_id,
       store_id = EXCLUDED.store_id,
       token_hash = EXCLUDED.token_hash,
       hmac_secret = EXCLUDED.hmac_secret,
       active = EXCLUDED.active`,
    [registerId, tenantId, storeId, tokenHash, hmacSecret, activeVal, now]
  );
}

/**
 * Bootstrap registered POS terminals and Admin API key from env (fail-closed in production)
 * or from the gitignored local dev credentials file in development/test.
 */
export async function bootstrapTerminalsAndAdmin() {
  const isProd = process.env.NODE_ENV === 'production';
  const devCreds = isProd ? null : loadOrCreateDevCredentials();

  configuredAdminKey = process.env.ADMIN_API_KEY || devCreds?.adminApiKey || null;
  configuredAdminTenantId = process.env.ADMIN_TENANT_ID || devCreds?.tenantId || 'tenant-default';
  configuredAdminStoreId = process.env.ADMIN_STORE_ID || devCreds?.storeId || 'store-01';

  if (isProd && (!configuredAdminKey || configuredAdminKey.length < 32)) {
    throw new Error('[AUTH] FATAL: ADMIN_API_KEY (min 32 chars) is required in production');
  }

  if (process.env.TERMINALS_JSON) {
    const parsedTerminals = JSON.parse(process.env.TERMINALS_JSON);
    if (!Array.isArray(parsedTerminals) || parsedTerminals.length === 0) {
      throw new Error('[AUTH] TERMINALS_JSON must be a non-empty array');
    }
    for (const t of parsedTerminals) {
      if (!t.registerId || !t.tenantId || !t.storeId || !t.apiKey || !t.hmacSecret) {
        throw new Error('[AUTH] Invalid terminal entry in TERMINALS_JSON');
      }
      await upsertTerminal(t);
    }
  } else if (process.env.REGISTER_API_KEY && process.env.SYNC_HMAC_SECRET) {
    await upsertTerminal({
      registerId: process.env.REGISTER_ID || 'REG-01',
      tenantId: process.env.TENANT_ID || 'tenant-default',
      storeId: process.env.STORE_ID || 'store-01',
      apiKey: process.env.REGISTER_API_KEY,
      hmacSecret: process.env.SYNC_HMAC_SECRET
    });
  } else if (!isProd && devCreds) {
    await upsertTerminal({
      registerId: devCreds.registerId,
      tenantId: devCreds.tenantId,
      storeId: devCreds.storeId,
      apiKey: devCreds.registerApiKey,
      hmacSecret: devCreds.syncHmacSecret
    });
  }

  if (isProd) {
    const activeCountRes = await query('SELECT COUNT(*) as count FROM terminals WHERE active = $1', [
      useSqlite ? 1 : true
    ]);
    if (parseInt(activeCountRes.rows[0].count, 10) === 0) {
      throw new Error('[AUTH] FATAL: At least one active terminal must be registered in production');
    }
  }
}

/**
 * Middleware enforcing per-terminal Bearer token, HMAC-SHA256 signature,
 * timestamp freshness, and nonce replay protection on Cloud Sync routes.
 */
export async function authenticateTerminalSync(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const registerId = req.headers['x-register-id'];
  const tsHeader = req.headers['x-sync-timestamp'];
  const nonce = req.headers['x-sync-nonce'];
  const sigHeader = req.headers['x-sync-signature'];

  if (
    !authHeader.startsWith('Bearer ') ||
    typeof registerId !== 'string' ||
    !registerId.trim() ||
    typeof tsHeader !== 'string' ||
    typeof nonce !== 'string' ||
    typeof sigHeader !== 'string'
  ) {
    return res.status(401).json({ error: 'Missing required terminal sync authentication headers' });
  }

  const token = authHeader.slice(7).trim();
  const timestampMs = Number(tsHeader);
  const now = Date.now();
  if (!Number.isFinite(timestampMs) || Math.abs(now - timestampMs) > TIMESTAMP_SKEW_MS) {
    return res.status(401).json({ error: 'Sync timestamp expired or outside allowed skew window' });
  }

  if (!NONCE_PATTERN.test(nonce)) {
    return res.status(401).json({ error: 'Invalid sync nonce format' });
  }

  if (!/^[a-fA-F0-9]{64}$/.test(sigHeader)) {
    return res.status(401).json({ error: 'Invalid sync signature format' });
  }

  try {
    const activeVal = useSqlite ? 1 : true;
    const termRes = await query(
      'SELECT register_id, tenant_id, store_id, token_hash, hmac_secret FROM terminals WHERE register_id = $1 AND active = $2',
      [registerId.trim(), activeVal]
    );

    if (termRes.rows.length === 0) {
      return res.status(401).json({ error: 'Unknown or inactive register terminal' });
    }

    const terminal = termRes.rows[0];
    const providedTokenHash = sha256Hex(token);

    if (
      !crypto.timingSafeEqual(
        Buffer.from(providedTokenHash, 'hex'),
        Buffer.from(terminal.token_hash, 'hex')
      )
    ) {
      return res.status(401).json({ error: 'Invalid terminal bearer token' });
    }

    // Enforce declared store/tenant headers match authoritative terminal registration
    const headerStoreId = req.headers['x-store-id'];
    const headerTenantId = req.headers['x-tenant-id'];
    if (headerStoreId !== undefined && headerStoreId !== terminal.store_id) {
      return res.status(403).json({ error: 'Store scope mismatch for terminal' });
    }
    if (headerTenantId !== undefined && headerTenantId !== terminal.tenant_id) {
      return res.status(403).json({ error: 'Tenant scope mismatch for terminal' });
    }

    // Verify canonical HMAC-SHA256 signature
    const bodyHash = sha256Hex(req.rawBody || Buffer.alloc(0));
    const canonical = `${req.method.toUpperCase()}\n${req.originalUrl}\n${tsHeader}\n${nonce}\n${bodyHash}`;
    const expectedSig = crypto
      .createHmac('sha256', terminal.hmac_secret)
      .update(canonical, 'utf8')
      .digest('hex');

    if (
      !crypto.timingSafeEqual(
        Buffer.from(expectedSig, 'hex'),
        Buffer.from(sigHeader, 'hex')
      )
    ) {
      return res.status(401).json({ error: 'Invalid sync HMAC signature' });
    }

    // Replay protection: record nonce atomically
    await query('DELETE FROM sync_nonces WHERE expires_at < $1', [now]);
    try {
      await query(
        'INSERT INTO sync_nonces (register_id, nonce, expires_at) VALUES ($1, $2, $3)',
        [terminal.register_id, nonce, now + TIMESTAMP_SKEW_MS]
      );
    } catch (_) {
      return res.status(401).json({ error: 'Replay attack detected: nonce already used' });
    }

    req.terminal = {
      registerId: terminal.register_id,
      tenantId: terminal.tenant_id,
      storeId: terminal.store_id
    };
    next();
  } catch (err) {
    console.error('[AUTH] Terminal sync authentication error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

export function verifyAdminToken(token) {
  if (!configuredAdminKey || !token) return null;
  if (!constantTimeHashEqual(token, configuredAdminKey)) {
    return null;
  }
  return {
    tenantId: configuredAdminTenantId,
    storeId: configuredAdminStoreId
  };
}

export function authenticateAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const apiKeyHeader = req.headers['x-admin-api-key'];
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : typeof apiKeyHeader === 'string'
      ? apiKeyHeader.trim()
      : '';

  const adminCtx = verifyAdminToken(token);
  if (!adminCtx) {
    return res.status(401).json({ error: 'Admin authentication required' });
  }

  const requestedStore = typeof req.query.store_id === 'string' && req.query.store_id.trim()
    ? req.query.store_id.trim()
    : adminCtx.storeId;

  req.admin = {
    tenantId: adminCtx.tenantId,
    storeId: requestedStore
  };
  next();
}

export function createRateLimiter({ windowMs = 60_000, maxRequests = 300 } = {}) {
  const buckets = new Map();

  return (req, res, next) => {
    const key = String(req.headers['x-register-id'] || req.ip || 'unknown');
    const now = Date.now();
    let bucket = buckets.get(key);

    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 1, resetAt: now + windowMs };
      buckets.set(key, bucket);
      return next();
    }

    bucket.count += 1;
    if (bucket.count > maxRequests) {
      return res.status(429).json({ error: 'Rate limit exceeded' });
    }
    return next();
  };
}
