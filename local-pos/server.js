import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import { getDb } from './db.js';
import { encrypt, decrypt, IntegrityError, getKeySourceInfo } from './crypto.js';
import {
  hashSecret,
  verifySecret,
  bootstrapDevCredentials,
  issueOperatorToken,
  revokeOperatorToken,
  authenticatePosOperator,
  requireManager,
  MAX_FAILED_ATTEMPTS,
  LOCKOUT_DURATION_MS
} from './auth.js';
import { appendAuditLog, verifyAuditLogChain } from './auditLog.js';
import { buildSyncAuthHeaders } from './syncSigner.js';

const app = express();
const IS_PROD = process.env.NODE_ENV === 'production';
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';

const devCreds = IS_PROD ? null : bootstrapDevCredentials();

const CLOUD_SERVER_URL = process.env.CLOUD_SERVER_URL || 'http://localhost:4000';
const REGISTER_ID = process.env.REGISTER_ID || devCreds?.registerId || 'REG-01';
const STORE_ID = process.env.STORE_ID || devCreds?.storeId || 'store-01';
const TENANT_ID = process.env.TENANT_ID || devCreds?.tenantId || 'tenant-default';
const REGISTER_API_KEY = process.env.REGISTER_API_KEY || devCreds?.registerApiKey;
const SYNC_HMAC_SECRET = process.env.SYNC_HMAC_SECRET || devCreds?.syncHmacSecret;

// Enforce fail-closed production configuration
if (IS_PROD) {
  const parsedCloud = new URL(CLOUD_SERVER_URL);
  const isLocalCloud = parsedCloud.hostname === 'localhost' || parsedCloud.hostname === '127.0.0.1';
  if (parsedCloud.protocol !== 'https:' && !isLocalCloud) {
    throw new Error('[SECURITY] FATAL: CLOUD_SERVER_URL must use https:// in production');
  }
  if (!REGISTER_API_KEY || REGISTER_API_KEY.length < 32) {
    throw new Error('[SECURITY] FATAL: REGISTER_API_KEY (min 32 chars) is required in production');
  }
  if (!SYNC_HMAC_SECRET || SYNC_HMAC_SECRET.length < 32) {
    throw new Error('[SECURITY] FATAL: SYNC_HMAC_SECRET (min 32 chars) is required in production');
  }
}

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
  : [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origin not allowed by CORS'));
    }
  })
);
app.use(express.json({ limit: '100kb' }));
app.use(express.static('public'));

// Simulated network state
let simulatedOffline = false;
let syncLogs = [];

function addSyncLog(message, type = 'info') {
  const timestamp = new Date().toLocaleTimeString();
  syncLogs.unshift({ timestamp, message, type });
  if (syncLogs.length > 50) syncLogs.pop();
}

function handleRouteError(res, err, contextLabel, db = null) {
  if (err instanceof IntegrityError) {
    console.error(`[CRYPTO INTEGRITY ALERT] ${contextLabel}:`, err.message);
    if (db) {
      appendAuditLog(db, {
        registerId: REGISTER_ID,
        storeId: STORE_ID,
        actor: 'system',
        action: 'INTEGRITY_VIOLATION',
        details: { context: contextLabel, reason: err.message }
      }).catch(() => {});
    }
    return res.status(500).json({ error: 'Data integrity verification failed' });
  }
  console.error(`[${contextLabel}]`, err);
  return res.status(500).json({ error: 'Internal server error' });
}

function buildSignedHeaders(method, url, bodyString = '') {
  return buildSyncAuthHeaders({
    method,
    url,
    bodyString,
    registerId: REGISTER_ID,
    storeId: STORE_ID,
    tenantId: TENANT_ID,
    apiKey: REGISTER_API_KEY,
    hmacSecret: SYNC_HMAC_SECRET
  });
}

// ==========================================================
// OPERATOR AUTHENTICATION & AUDIT ENDPOINTS
// ==========================================================

app.post('/api/auth/login', async (req, res) => {
  const { username, pin } = req.body || {};
  if (typeof username !== 'string' || typeof pin !== 'string' || !username.trim() || !pin) {
    return res.status(400).json({ error: 'Username and PIN are required' });
  }

  let db;
  try {
    db = await getDb();
    const cleanUser = username.trim().toLowerCase();
    const operator = await db.get(
      'SELECT * FROM pos_operators WHERE username = ? AND active = 1',
      [cleanUser]
    );

    if (!operator) {
      await appendAuditLog(db, {
        registerId: REGISTER_ID,
        storeId: STORE_ID,
        actor: cleanUser,
        action: 'AUTH_FAILED',
        details: { reason: 'unknown_operator' }
      });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (operator.locked_until && new Date(operator.locked_until).getTime() > Date.now()) {
      await appendAuditLog(db, {
        registerId: REGISTER_ID,
        storeId: STORE_ID,
        actor: cleanUser,
        action: 'AUTH_LOCKED_ATTEMPT',
        details: { locked_until: operator.locked_until }
      });
      return res.status(429).json({
        error: 'Operator locked out due to repeated failed attempts. Try again later.'
      });
    }

    const valid = verifySecret(pin, operator.pin_hash);
    if (!valid) {
      const nextAttempts = (operator.failed_attempts || 0) + 1;
      const nowIso = new Date().toISOString();

      if (nextAttempts >= MAX_FAILED_ATTEMPTS) {
        const lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString();
        await db.run(
          'UPDATE pos_operators SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?',
          [nextAttempts, lockedUntil, nowIso, operator.id]
        );
        await appendAuditLog(db, {
          registerId: REGISTER_ID,
          storeId: STORE_ID,
          actor: cleanUser,
          action: 'AUTH_LOCKOUT',
          details: { failed_attempts: nextAttempts, locked_until: lockedUntil }
        });
        return res.status(429).json({
          error: 'Too many failed PIN attempts. Account locked for 5 minutes.'
        });
      }

      await db.run(
        'UPDATE pos_operators SET failed_attempts = ?, updated_at = ? WHERE id = ?',
        [nextAttempts, nowIso, operator.id]
      );
      await appendAuditLog(db, {
        registerId: REGISTER_ID,
        storeId: STORE_ID,
        actor: cleanUser,
        action: 'AUTH_FAILED',
        details: { failed_attempts: nextAttempts }
      });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const nowIso = new Date().toISOString();
    await db.run(
      'UPDATE pos_operators SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
      [nowIso, operator.id]
    );

    const token = issueOperatorToken(operator);
    await appendAuditLog(db, {
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      actor: operator.username,
      action: 'AUTH_LOGIN',
      details: { role: operator.role }
    });

    res.json({
      status: 'success',
      token,
      operator: { username: operator.username, role: operator.role },
      registerId: REGISTER_ID,
      storeId: STORE_ID
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /api/auth/login', db);
  }
});

app.post('/api/auth/logout', authenticatePosOperator, async (req, res) => {
  let db;
  try {
    db = await getDb();
    revokeOperatorToken(req.operator.jti);
    await appendAuditLog(db, {
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      actor: req.operator.sub,
      action: 'AUTH_LOGOUT',
      details: {}
    });
    res.json({ status: 'success' });
  } catch (error) {
    return handleRouteError(res, error, 'POST /api/auth/logout', db);
  }
});

app.get('/api/auth/me', authenticatePosOperator, (req, res) => {
  res.json({
    status: 'success',
    operator: { username: req.operator.sub, role: req.operator.role },
    registerId: REGISTER_ID,
    storeId: STORE_ID
  });
});

app.post('/api/auth/operators', authenticatePosOperator, requireManager, async (req, res) => {
  const { username, pin, role } = req.body || {};
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_-]{3,32}$/.test(username.trim())) {
    return res.status(400).json({ error: 'Invalid username format (3-32 alphanumeric chars)' });
  }
  if (!['cashier', 'manager'].includes(role)) {
    return res.status(400).json({ error: "Role must be 'cashier' or 'manager'" });
  }
  if (typeof pin !== 'string' || pin.length < 6 || pin.length > 64) {
    return res.status(400).json({ error: 'PIN/password must be between 6 and 64 characters' });
  }

  let db;
  try {
    db = await getDb();
    const cleanUser = username.trim().toLowerCase();
    const pinHash = hashSecret(pin);
    const now = new Date().toISOString();

    await db.run(
      `INSERT INTO pos_operators (username, role, pin_hash, active, failed_attempts, locked_until, created_at, updated_at)
       VALUES (?, ?, ?, 1, 0, NULL, ?, ?)
       ON CONFLICT(username) DO UPDATE SET role = ?, pin_hash = ?, active = 1, failed_attempts = 0, locked_until = NULL, updated_at = ?`,
      [cleanUser, role, pinHash, now, now, role, pinHash, now]
    );

    await appendAuditLog(db, {
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      actor: req.operator.sub,
      action: 'OPERATOR_UPSERT',
      details: { targetUsername: cleanUser, role }
    });

    res.status(201).json({ status: 'success', username: cleanUser, role });
  } catch (error) {
    return handleRouteError(res, error, 'POST /api/auth/operators', db);
  }
});

app.get('/api/audit/verify', authenticatePosOperator, requireManager, async (req, res) => {
  let db;
  try {
    db = await getDb();
    const verification = await verifyAuditLogChain(db);
    res.json({ status: 'success', ...verification });
  } catch (error) {
    return handleRouteError(res, error, 'GET /api/audit/verify', db);
  }
});

// ==========================================================
// POS ENDPOINTS
// ==========================================================

// Get active register shift
app.get('/api/shifts/active', authenticatePosOperator, async (req, res) => {
  let db;
  try {
    db = await getDb();
    const activeShift = await db.get("SELECT * FROM register_shifts WHERE status = 'open' LIMIT 1");
    if (activeShift) {
      const decryptedShift = {
        ...activeShift,
        opening_float: decrypt(activeShift.opening_float, 'register_shifts:opening_float'),
        closing_cash: decrypt(activeShift.closing_cash, 'register_shifts:closing_cash'),
        actual_cash: decrypt(activeShift.actual_cash, 'register_shifts:actual_cash'),
        discrepancy: decrypt(activeShift.discrepancy, 'register_shifts:discrepancy')
      };
      res.json({ status: 'success', data: decryptedShift });
    } else {
      res.status(404).json({ status: 'error', message: 'No active shift found' });
    }
  } catch (error) {
    return handleRouteError(res, error, 'GET /api/shifts/active', db);
  }
});

// Get expected running totals for active register shift
app.get('/api/shifts/active/totals', authenticatePosOperator, async (req, res) => {
  let db;
  try {
    db = await getDb();
    const activeShift = await db.get("SELECT id, opening_float FROM register_shifts WHERE status = 'open' LIMIT 1");
    if (!activeShift) {
      return res.status(404).json({ status: 'error', message: 'No active shift found' });
    }

    const sales = await db.all('SELECT id, total_amount, payment_method FROM sales WHERE shift_id = ?', [activeShift.id]);

    let cash = 0;
    let card = 0;
    let mobile = 0;
    for (const s of sales) {
      const amt = decrypt(s.total_amount, `sales:${s.id}:total_amount`);
      const method = decrypt(s.payment_method, `sales:${s.id}:payment_method`);
      if (method === 'Cash') cash += amt;
      else if (method === 'Card') card += amt;
      else if (method === 'Mobile') mobile += amt;
    }

    res.json({
      status: 'success',
      cash_sales: cash,
      card_sales: card,
      mobile_sales: mobile,
      total_sales: cash + card + mobile
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /api/shifts/active/totals', db);
  }
});

// Open a new register shift
app.post('/api/shifts/open', authenticatePosOperator, async (req, res) => {
  const { opening_float } = req.body || {};
  const floatNum = Number(opening_float);
  if (!Number.isFinite(floatNum) || floatNum < 0) {
    return res.status(400).json({ status: 'error', message: 'opening_float must be a non-negative number' });
  }

  let db;
  try {
    db = await getDb();
    const activeShift = await db.get("SELECT id FROM register_shifts WHERE status = 'open' LIMIT 1");
    if (activeShift) {
      return res.status(400).json({ status: 'error', message: 'A register shift is already open' });
    }

    const openedAt = new Date().toISOString();
    const encryptedFloat = encrypt(floatNum, 'register_shifts:opening_float');
    const result = await db.run(
      'INSERT INTO register_shifts (register_id, opening_float, opened_at, status) VALUES (?, ?, ?, ?)',
      [REGISTER_ID, encryptedFloat, openedAt, 'open']
    );

    await appendAuditLog(db, {
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      actor: req.operator.sub,
      action: 'SHIFT_OPEN',
      details: { shiftId: result.lastID, opening_float: floatNum }
    });

    addSyncLog(`Register Shift Opened with float: Rs. ${floatNum}`, 'success');
    res.json({
      status: 'success',
      data: { id: result.lastID, register_id: REGISTER_ID, opening_float: floatNum, opened_at: openedAt, status: 'open' }
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /api/shifts/open', db);
  }
});

// Close active register shift and return reconciliation totals
app.post('/api/shifts/close', authenticatePosOperator, async (req, res) => {
  const { actual_cash } = req.body || {};
  const actualCashNum = Number(actual_cash);
  if (!Number.isFinite(actualCashNum) || actualCashNum < 0) {
    return res.status(400).json({ status: 'error', message: 'actual_cash must be a non-negative number' });
  }

  let db;
  try {
    db = await getDb();
    const activeShift = await db.get("SELECT * FROM register_shifts WHERE status = 'open' LIMIT 1");
    if (!activeShift) {
      return res.status(404).json({ status: 'error', message: 'No active register shift to close' });
    }

    const sales = await db.all('SELECT id, total_amount, payment_method FROM sales WHERE shift_id = ?', [activeShift.id]);

    let cashSales = 0;
    let cardSales = 0;
    let mobileSales = 0;
    for (const s of sales) {
      const amt = decrypt(s.total_amount, `sales:${s.id}:total_amount`);
      const method = decrypt(s.payment_method, `sales:${s.id}:payment_method`);
      if (method === 'Cash') cashSales += amt;
      else if (method === 'Card') cardSales += amt;
      else if (method === 'Mobile') mobileSales += amt;
    }

    const decryptedOpeningFloat = decrypt(activeShift.opening_float, 'register_shifts:opening_float');
    const expectedClosingCash = decryptedOpeningFloat + cashSales;
    const discrepancy = actualCashNum - expectedClosingCash;
    const closedAt = new Date().toISOString();

    const encryptedExpected = encrypt(expectedClosingCash, 'register_shifts:closing_cash');
    const encryptedActual = encrypt(actualCashNum, 'register_shifts:actual_cash');
    const encryptedDiscrepancy = encrypt(discrepancy, 'register_shifts:discrepancy');

    await db.run(
      `UPDATE register_shifts
       SET closing_cash = ?, actual_cash = ?, discrepancy = ?, closed_at = ?, status = 'closed'
       WHERE id = ?`,
      [encryptedExpected, encryptedActual, encryptedDiscrepancy, closedAt, activeShift.id]
    );

    await appendAuditLog(db, {
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      actor: req.operator.sub,
      action: 'SHIFT_CLOSE',
      details: {
        shiftId: activeShift.id,
        expected_cash: expectedClosingCash,
        actual_cash: actualCashNum,
        discrepancy
      }
    });

    addSyncLog(`Register Shift Closed. Discrepancy: Rs. ${discrepancy.toFixed(2)}`, discrepancy === 0 ? 'success' : 'warning');

    await purgeOldSyncedData(db);

    res.json({
      status: 'success',
      data: {
        id: activeShift.id,
        opening_float: decryptedOpeningFloat,
        cash_sales: cashSales,
        card_sales: cardSales,
        mobile_sales: mobileSales,
        total_sales: cashSales + cardSales + mobileSales,
        expected_cash: expectedClosingCash,
        actual_cash: actualCashNum,
        discrepancy,
        opened_at: activeShift.opened_at,
        closed_at: closedAt
      }
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /api/shifts/close', db);
  }
});

// Get local exchange rates
app.get('/api/exchange-rates', async (req, res) => {
  try {
    const db = await getDb();
    const rates = await db.all('SELECT * FROM exchange_rates');
    res.json(rates);
  } catch (error) {
    return handleRouteError(res, error, 'GET /api/exchange-rates');
  }
});

// Get local catalog
app.get('/api/products', async (req, res) => {
  try {
    const db = await getDb();
    const products = await db.all('SELECT * FROM products');
    res.json(products);
  } catch (error) {
    return handleRouteError(res, error, 'GET /api/products');
  }
});

// Process a POS transaction locally (offline-first) with Authenticated Encryption at Rest
app.post('/api/sales', authenticatePosOperator, async (req, res) => {
  const { items, paymentMethod, totalAmount } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Cart is empty' });
  }
  if (!['Cash', 'Card', 'Mobile'].includes(paymentMethod)) {
    return res.status(400).json({ error: "Invalid paymentMethod. Must be 'Cash', 'Card', or 'Mobile'" });
  }
  const totalNum = Number(totalAmount);
  if (!Number.isFinite(totalNum) || totalNum < 0) {
    return res.status(400).json({ error: 'Invalid totalAmount' });
  }
  for (const item of items) {
    if (
      !item ||
      !Number.isInteger(item.productId) ||
      !Number.isInteger(item.quantity) ||
      item.quantity <= 0 ||
      !Number.isFinite(Number(item.price)) ||
      Number(item.price) < 0
    ) {
      return res.status(400).json({ error: 'Invalid cart item payload' });
    }
  }

  let db;
  try {
    db = await getDb();

    // Shift Gate check
    const activeShift = await db.get("SELECT id FROM register_shifts WHERE status = 'open' LIMIT 1");
    if (!activeShift) {
      return res.status(400).json({ error: 'Register shift is locked. You must open a shift with an initial cash float to checkout.' });
    }

    const saleId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    await db.run('BEGIN TRANSACTION;');

    const encryptedTotal = encrypt(totalNum, `sales:${saleId}:total_amount`);
    const encryptedMethod = encrypt(paymentMethod, `sales:${saleId}:payment_method`);
    await db.run(
      'INSERT INTO sales (id, register_id, total_amount, payment_method, created_at, synced, shift_id) VALUES (?, ?, ?, ?, ?, 0, ?)',
      [saleId, REGISTER_ID, encryptedTotal, encryptedMethod, createdAt, activeShift.id]
    );

    for (const item of items) {
      const existingProduct = await db.get('SELECT id FROM products WHERE id = ?', [item.productId]);
      if (!existingProduct) {
        await db.run('ROLLBACK;');
        return res.status(400).json({ error: `Unknown productId: ${item.productId}` });
      }

      const encryptedQty = encrypt(item.quantity, `sale_items:${saleId}:${item.productId}:quantity`);
      const encryptedPrice = encrypt(Number(item.price), `sale_items:${saleId}:${item.productId}:unit_price`);
      await db.run(
        'INSERT INTO sale_items (sale_id, product_id, quantity, unit_price) VALUES (?, ?, ?, ?)',
        [saleId, item.productId, encryptedQty, encryptedPrice]
      );

      await db.run(
        'UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ?',
        [item.quantity, item.productId]
      );
    }

    await db.run('COMMIT;');

    await appendAuditLog(db, {
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      actor: req.operator.sub,
      action: 'SALE_CREATED',
      details: { saleId, totalAmount: totalNum, paymentMethod, itemCount: items.length }
    });

    addSyncLog(`Sale created locally: ${saleId.slice(0, 8)}... Total: Rs. ${totalNum}`, 'info');

    res.status(201).json({
      id: saleId,
      registerId: REGISTER_ID,
      totalAmount: totalNum,
      paymentMethod,
      createdAt,
      synced: 0,
      shiftId: activeShift.id
    });
  } catch (error) {
    try {
      const rollbackDb = db || (await getDb());
      await rollbackDb.run('ROLLBACK;');
    } catch (_) {}
    return handleRouteError(res, error, 'POST /api/sales', db);
  }
});

// Get sync status
app.get('/api/sync/status', authenticatePosOperator, async (req, res) => {
  try {
    const db = await getDb();
    const unsyncedCount = await db.get('SELECT COUNT(*) as count FROM sales WHERE synced = 0');
    res.json({
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      unsyncedCount: unsyncedCount.count,
      simulatedOffline,
      syncLogs
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /api/sync/status');
  }
});

// Configure simulated network status
app.post('/api/sim-network', authenticatePosOperator, async (req, res) => {
  const { offline } = req.body || {};
  if (typeof offline !== 'boolean') {
    return res.status(400).json({ error: "Invalid body. 'offline' boolean required." });
  }
  simulatedOffline = offline;
  addSyncLog(`Simulated connection: ${offline ? 'OFFLINE' : 'ONLINE'}`, offline ? 'warning' : 'success');
  try {
    const db = await getDb();
    await appendAuditLog(db, {
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      actor: req.operator.sub,
      action: 'NETWORK_MODE_CHANGE',
      details: { offline }
    });
  } catch (_) {}
  res.json({ simulatedOffline });
});

// Manually trigger synchronization
app.post('/api/sync/trigger', authenticatePosOperator, async (req, res) => {
  if (simulatedOffline) {
    return res.status(400).json({ error: 'Cannot sync while network simulation is OFFLINE' });
  }
  const syncSuccess = await syncData();
  if (syncSuccess) {
    res.json({ success: true, message: 'Manual synchronization completed' });
  } else {
    res.status(503).json({ success: false, message: 'Synchronization failed. Cloud server unreachable.' });
  }
});

// Core Sync Logic
async function syncData() {
  if (simulatedOffline) return false;

  let db;
  try {
    db = await getDb();

    // 1. Sync Sales (Local SQLite -> Cloud PG)
    const unsyncedSales = await db.all('SELECT * FROM sales WHERE synced = 0');

    if (unsyncedSales.length > 0) {
      const salesPayload = [];
      for (const sale of unsyncedSales) {
        const items = await db.all('SELECT * FROM sale_items WHERE sale_id = ?', [sale.id]);
        salesPayload.push({
          id: sale.id,
          total_amount: decrypt(sale.total_amount, `sales:${sale.id}:total_amount`),
          payment_method: decrypt(sale.payment_method, `sales:${sale.id}:payment_method`),
          created_at: sale.created_at,
          items: items.map((i) => ({
            productId: i.product_id,
            quantity: decrypt(i.quantity, `sale_items:${sale.id}:${i.product_id}:quantity`),
            unitPrice: decrypt(i.unit_price, `sale_items:${sale.id}:${i.product_id}:unit_price`)
          }))
        });
      }

      addSyncLog(`Attempting to sync ${unsyncedSales.length} transaction(s)...`, 'info');

      const syncUrl = `${CLOUD_SERVER_URL}/api/sync/sales`;
      const bodyString = JSON.stringify({
        registerId: REGISTER_ID,
        storeId: STORE_ID,
        tenantId: TENANT_ID,
        sales: salesPayload
      });

      const syncResponse = await fetch(syncUrl, {
        method: 'POST',
        headers: buildSignedHeaders('POST', syncUrl, bodyString),
        body: bodyString
      });

      if (!syncResponse.ok) {
        throw new Error(`Cloud server returned ${syncResponse.status}`);
      }

      const now = new Date().toISOString();
      for (const sale of unsyncedSales) {
        await db.run('UPDATE sales SET synced = 1, synced_at = ? WHERE id = ?', [now, sale.id]);
      }

      await appendAuditLog(db, {
        registerId: REGISTER_ID,
        storeId: STORE_ID,
        actor: 'system',
        action: 'SYNC_SALES_SUCCESS',
        details: { count: unsyncedSales.length }
      });

      addSyncLog(`Successfully synchronized ${unsyncedSales.length} transaction(s) to cloud!`, 'success');
      await purgeOldSyncedData(db);
    }

    // 2. Sync Exchange Rates (Cloud -> Local SQLite)
    try {
      const rateUrl = `${CLOUD_SERVER_URL}/api/sync/exchange-rates`;
      const rateResponse = await fetch(rateUrl, {
        method: 'GET',
        headers: buildSignedHeaders('GET', rateUrl)
      });
      if (rateResponse.ok) {
        const rates = await rateResponse.json();
        for (const r of rates) {
          await db.run(
            `INSERT INTO exchange_rates (currency, rate, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(currency) DO UPDATE SET rate = ?, updated_at = ?`,
            [r.currency, r.rate, r.updated_at, r.rate, r.updated_at]
          );
        }
      }
    } catch (e) {
      console.warn('Could not sync exchange rates from cloud. Using local cache:', e.message);
    }

    // 3. Sync Catalog (Cloud PG -> Local SQLite) - Incremental Timestamp Replication
    const lastUpdatedRow = await db.get('SELECT MAX(updated_at) as last_updated FROM products');
    const since = lastUpdatedRow ? lastUpdatedRow.last_updated : null;
    const catalogUrl =
      `${CLOUD_SERVER_URL}/api/sync/catalog` + (since ? `?since=${encodeURIComponent(since)}` : '');

    const catalogResponse = await fetch(catalogUrl, {
      method: 'GET',
      headers: buildSignedHeaders('GET', catalogUrl)
    });

    if (catalogResponse.ok) {
      const cloudProducts = await catalogResponse.json();

      if (cloudProducts.length > 0) {
        addSyncLog(`Received catalog updates for ${cloudProducts.length} product(s).`, 'info');

        for (const cp of cloudProducts) {
          const pendingQtyRows = await db.all(
            `SELECT si.sale_id, si.product_id, si.quantity
             FROM sale_items si
             JOIN sales s ON s.id = si.sale_id
             WHERE si.product_id = ? AND s.synced = 0`,
            [cp.id]
          );

          let pendingQty = 0;
          for (const pr of pendingQtyRows) {
            pendingQty += decrypt(
              pr.quantity,
              `sale_items:${pr.sale_id}:${pr.product_id}:quantity`
            );
          }
          const adjustedStock = cp.stock_quantity - pendingQty;

          const existing = await db.get('SELECT id FROM products WHERE id = ?', [cp.id]);
          if (existing) {
            await db.run(
              `UPDATE products
               SET name = ?, sku = ?, price = ?, stock_quantity = ?, updated_at = ?
               WHERE id = ?`,
              [cp.name, cp.sku, cp.price, adjustedStock, cp.updated_at, cp.id]
            );
          } else {
            await db.run(
              `INSERT INTO products (id, name, sku, price, stock_quantity, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [cp.id, cp.name, cp.sku, cp.price, adjustedStock, cp.updated_at]
            );
          }
        }
      }
    }

    return true;
  } catch (error) {
    if (error instanceof IntegrityError) {
      console.error('[CRYPTO INTEGRITY ALERT] syncData aborted:', error.message);
      if (db) {
        await appendAuditLog(db, {
          registerId: REGISTER_ID,
          storeId: STORE_ID,
          actor: 'system',
          action: 'INTEGRITY_VIOLATION',
          details: { context: 'syncData', reason: error.message }
        }).catch(() => {});
      }
    }
    addSyncLog(`Sync Failed: ${error.message}`, 'error');
    return false;
  }
}

// Purges synced historical sales and reclaims storage space on disk via SQLite vacuum (never purges audit_logs)
async function purgeOldSyncedData(db) {
  try {
    const thresholdDays = parseInt(
      process.env.PURGE_THRESHOLD_DAYS !== undefined ? process.env.PURGE_THRESHOLD_DAYS : '30',
      10
    );
    const cutOffDate = new Date(Date.now() - thresholdDays * 24 * 60 * 60 * 1000).toISOString();

    addSyncLog(`Auditing database for cleanup. Purging synced records older than ${thresholdDays} days...`, 'info');

    const oldSyncedSales = await db.all(
      'SELECT id FROM sales WHERE synced = 1 AND created_at < ?',
      [cutOffDate]
    );

    if (oldSyncedSales.length > 0) {
      const ids = oldSyncedSales.map((s) => s.id);

      await db.run('BEGIN TRANSACTION;');
      for (const id of ids) {
        await db.run('DELETE FROM sale_items WHERE sale_id = ?', [id]);
        await db.run('DELETE FROM sales WHERE id = ?', [id]);
      }
      await db.run('COMMIT;');

      await appendAuditLog(db, {
        registerId: REGISTER_ID,
        storeId: STORE_ID,
        actor: 'system',
        action: 'DATA_PURGE',
        details: { purgedSalesCount: oldSyncedSales.length, thresholdDays }
      });

      addSyncLog(`Purged ${oldSyncedSales.length} historical synced sales and their line items.`, 'success');
    } else {
      addSyncLog('No historical synced sales matched the cleanup cutoff.', 'info');
    }

    addSyncLog('Executing SQLite vacuum database compaction...', 'info');
    await db.run('VACUUM;');
    addSyncLog('Database compaction complete.', 'success');
  } catch (error) {
    console.error('[Database Purge Error]:', error);
    addSyncLog(`Database cleanup failed: ${error.message}`, 'error');
  }
}

// Background sync loop
setInterval(async () => {
  await syncData();
}, 5000);

getDb()
  .then(async (db) => {
    const keyInfo = getKeySourceInfo();
    await appendAuditLog(db, {
      registerId: REGISTER_ID,
      storeId: STORE_ID,
      actor: 'system',
      action: 'POS_BOOT',
      details: { keySource: keyInfo.keySource, algorithm: keyInfo.algorithm }
    });

    app.listen(PORT, HOST, () => {
      console.log(`Local POS Server running on ${HOST}:${PORT} (Register: ${REGISTER_ID}, Store: ${STORE_ID}, KeySource: ${keyInfo.keySource})`);
      addSyncLog(`Register started. Register ID: ${REGISTER_ID}`, 'success');
    });
  })
  .catch((err) => {
    console.error('Local POS failed to initialize:', err);
    process.exit(1);
  });
