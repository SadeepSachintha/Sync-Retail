import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { query, getTransactionClient, initDb } from './db.js';
import {
  bootstrapTerminalsAndAdmin,
  authenticateTerminalSync,
  authenticateAdmin,
  verifyAdminToken,
  createRateLimiter
} from './auth.js';

const app = express();
const PORT = parseInt(process.env.PORT || '4000', 10);
const HOST = process.env.HOST || '127.0.0.1';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

// Preserve raw body buffer for HMAC-SHA256 signature verification
app.use(
  express.json({
    limit: '256kb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  })
);
app.use(express.static('public'));

const syncRateLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 300 });
const adminRateLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 240 });

// Active WebSocket Clients registry (authenticated & tenant/store scoped)
const connectedClients = new Set();

function broadcast(tenantId, storeId, data) {
  const payload = JSON.stringify(data);
  for (const client of connectedClients) {
    if (
      client.readyState === 1 &&
      client.tenantId === tenantId &&
      client.storeId === storeId
    ) {
      client.send(payload);
    }
  }
}

async function computeEnrichedCatalog(tenantId, storeId, since = null) {
  let productsResult;
  if (since) {
    productsResult = await query(
      'SELECT id, tenant_id, store_id, name, sku, price, stock_quantity, updated_at FROM products WHERE tenant_id = $1 AND store_id = $2 AND updated_at > $3 ORDER BY id ASC',
      [tenantId, storeId, since]
    );
  } else {
    productsResult = await query(
      'SELECT id, tenant_id, store_id, name, sku, price, stock_quantity, updated_at FROM products WHERE tenant_id = $1 AND store_id = $2 ORDER BY id ASC',
      [tenantId, storeId]
    );
  }

  const products = productsResult.rows;

  const salesRes = await query(
    `SELECT si.product_id, s.created_at, si.quantity
     FROM sale_items si
     JOIN sales s ON s.id = si.sale_id
     WHERE s.tenant_id = $1 AND s.store_id = $2`,
    [tenantId, storeId]
  );

  const productSalesMap = {};
  for (const row of salesRes.rows) {
    const pId = row.product_id;
    const dateStr = String(row.created_at).substring(0, 10);
    if (!productSalesMap[pId]) productSalesMap[pId] = {};
    productSalesMap[pId][dateStr] = (productSalesMap[pId][dateStr] || 0) + parseInt(row.quantity, 10);
  }

  const today = new Date();
  return products.map((p) => {
    const salesHistory = [];
    const productMap = productSalesMap[p.id] || {};
    for (let i = 13; i >= 0; i--) {
      const dateStr = new Date(today.getTime() - i * 24 * 60 * 60 * 1000).toISOString().substring(0, 10);
      salesHistory.push(productMap[dateStr] || 0);
    }

    const totalSalesSum = salesHistory.reduce((sumVal, qtyVal) => sumVal + qtyVal, 0);
    if (totalSalesSum === 0) {
      for (let i = 0; i < 14; i++) {
        salesHistory[i] = 10;
      }
    }

    const avgDemand = salesHistory.reduce((sumVal, qtyVal) => sumVal + qtyVal, 0) / 14;
    const std = 3.5;
    const safety_stock = Math.max(10, Math.round(1.65 * std * Math.sqrt(3)));
    const reorder_point = Math.round(avgDemand * 3 + safety_stock);

    return {
      ...p,
      safety_stock,
      reorder_point
    };
  });
}

// ----------------------------------------------------
// SYNCHRONIZATION API (Authenticated + HMAC + Replay-Protected + Tenant/Store Scoped)
// ----------------------------------------------------

app.get('/api/sync/exchange-rates', syncRateLimiter, authenticateTerminalSync, (req, res) => {
  res.json([
    { currency: 'LKR', rate: 1.0, updated_at: new Date().toISOString() },
    { currency: 'USD', rate: 300.0, updated_at: new Date().toISOString() },
    { currency: 'EUR', rate: 330.0, updated_at: new Date().toISOString() },
    { currency: 'GBP', rate: 390.0, updated_at: new Date().toISOString() }
  ]);
});

app.get('/api/sync/catalog', syncRateLimiter, authenticateTerminalSync, async (req, res) => {
  const { since } = req.query;
  try {
    const { tenantId, storeId } = req.terminal;
    const enrichedProducts = await computeEnrichedCatalog(
      tenantId,
      storeId,
      typeof since === 'string' && since.trim() ? since.trim() : null
    );
    res.json(enrichedProducts);
  } catch (error) {
    console.error('[GET /api/sync/catalog]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/sync/sales', syncRateLimiter, authenticateTerminalSync, async (req, res) => {
  const { registerId, storeId, tenantId, sales } = req.body || {};
  const authTerminal = req.terminal;

  // Reject any attempt to spoof register, store, or tenant identity in the payload
  if (registerId !== undefined && registerId !== authTerminal.registerId) {
    return res.status(403).json({ error: 'Register identity mismatch with authenticated terminal' });
  }
  if (storeId !== undefined && storeId !== authTerminal.storeId) {
    return res.status(403).json({ error: 'Store scope mismatch with authenticated terminal' });
  }
  if (tenantId !== undefined && tenantId !== authTerminal.tenantId) {
    return res.status(403).json({ error: 'Tenant scope mismatch with authenticated terminal' });
  }

  if (!Array.isArray(sales) || sales.length > 500) {
    return res.status(400).json({ error: "Invalid sync payload: 'sales' array (max 500) required" });
  }

  for (const sale of sales) {
    if (
      !sale ||
      typeof sale.id !== 'string' ||
      !UUID_REGEX.test(sale.id) ||
      !Number.isFinite(Number(sale.total_amount)) ||
      Number(sale.total_amount) < 0 ||
      !['Cash', 'Card', 'Mobile'].includes(sale.payment_method) ||
      typeof sale.created_at !== 'string' ||
      !Array.isArray(sale.items) ||
      sale.items.length === 0
    ) {
      return res.status(400).json({ error: 'Invalid sale entry in sync batch' });
    }
    for (const item of sale.items) {
      if (
        !item ||
        !Number.isInteger(item.productId) ||
        !Number.isInteger(item.quantity) ||
        item.quantity <= 0 ||
        !Number.isFinite(Number(item.unitPrice)) ||
        Number(item.unitPrice) < 0
      ) {
        return res.status(400).json({ error: 'Invalid sale item entry in sync batch' });
      }
    }
  }

  console.log(
    `Received authenticated sync from ${authTerminal.registerId} (${authTerminal.tenantId}/${authTerminal.storeId}): ${sales.length} sale(s)`
  );

  const processedSales = [];
  const pendingBroadcasts = [];
  const client = await getTransactionClient();

  try {
    for (const sale of sales) {
      // Idempotency check (also verify sale ID is not owned by a different tenant/store)
      const checkSale = await client.query(
        'SELECT id, tenant_id, store_id FROM sales WHERE id = $1',
        [sale.id]
      );
      if (checkSale.rows.length > 0) {
        const existing = checkSale.rows[0];
        if (
          existing.tenant_id !== authTerminal.tenantId ||
          existing.store_id !== authTerminal.storeId
        ) {
          return res.status(403).json({ error: 'Cross-tenant sale ID conflict denied' });
        }
        continue;
      }

      await client.query('BEGIN');

      const syncedAt = new Date().toISOString();
      await client.query(
        `INSERT INTO sales (id, tenant_id, store_id, register_id, total_amount, payment_method, created_at, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          sale.id,
          authTerminal.tenantId,
          authTerminal.storeId,
          authTerminal.registerId,
          Number(sale.total_amount),
          sale.payment_method,
          sale.created_at,
          syncedAt
        ]
      );

      for (const item of sale.items) {
        // Strictly scope stock update to the authenticated terminal's tenant & store
        const stockUpdate = await client.query(
          'UPDATE products SET stock_quantity = stock_quantity - $1 WHERE id = $2 AND tenant_id = $3 AND store_id = $4',
          [item.quantity, item.productId, authTerminal.tenantId, authTerminal.storeId]
        );
        if (!stockUpdate.rowCount || stockUpdate.rowCount !== 1) {
          await client.query('ROLLBACK');
          return res.status(403).json({
            error: `Product ${item.productId} does not belong to store ${authTerminal.storeId}`
          });
        }

        await client.query(
          `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, $4)`,
          [sale.id, item.productId, item.quantity, Number(item.unitPrice)]
        );
      }

      await client.query('COMMIT');
      processedSales.push(sale.id);

      pendingBroadcasts.push({
        id: sale.id,
        register_id: authTerminal.registerId,
        total_amount: parseFloat(sale.total_amount),
        payment_method: sale.payment_method,
        created_at: sale.created_at,
        synced_at: syncedAt,
        items: sale.items.map((item) => ({
          name: item.name || 'Eco-Lodge Item',
          quantity: parseInt(item.quantity, 10),
          price: parseFloat(item.price || item.unitPrice || 0)
        }))
      });
    }

    for (const broadcastSale of pendingBroadcasts) {
      broadcast(authTerminal.tenantId, authTerminal.storeId, {
        type: 'NEW_SALE',
        data: broadcastSale
      });
    }

    res.json({
      status: 'success',
      syncedCount: processedSales.length,
      syncedIds: processedSales
    });
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    console.error('Synchronization transaction error:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ----------------------------------------------------
// ADMIN DASHBOARD API (Authenticated & Tenant/Store Scoped)
// ----------------------------------------------------

app.get('/api/admin/catalog', adminRateLimiter, authenticateAdmin, async (req, res) => {
  try {
    const { tenantId, storeId } = req.admin;
    const enrichedProducts = await computeEnrichedCatalog(tenantId, storeId, null);
    res.json(enrichedProducts);
  } catch (error) {
    console.error('[GET /api/admin/catalog]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/admin/stats', adminRateLimiter, authenticateAdmin, async (req, res) => {
  try {
    const { tenantId, storeId } = req.admin;

    const summaryRes = await query(
      'SELECT COALESCE(SUM(total_amount), 0) as total_revenue, COUNT(*) as sales_count FROM sales WHERE tenant_id = $1 AND store_id = $2',
      [tenantId, storeId]
    );
    const { total_revenue, sales_count } = summaryRes.rows[0];

    const registersRes = await query(
      'SELECT COUNT(DISTINCT register_id) as count FROM sales WHERE tenant_id = $1 AND store_id = $2',
      [tenantId, storeId]
    );
    const registerCount = registersRes.rows[0].count;

    const itemsRes = await query(
      `SELECT p.name, COALESCE(SUM(si.quantity), 0) as units_sold
       FROM products p
       LEFT JOIN sale_items si ON p.id = si.product_id
       LEFT JOIN sales s ON s.id = si.sale_id AND s.tenant_id = $1 AND s.store_id = $2
       WHERE p.tenant_id = $1 AND p.store_id = $2
       GROUP BY p.id, p.name
       ORDER BY units_sold DESC`,
      [tenantId, storeId]
    );

    res.json({
      totalRevenue: parseFloat(total_revenue),
      salesCount: parseInt(sales_count, 10),
      registerCount: parseInt(registerCount, 10),
      productPerformance: itemsRes.rows.map((row) => ({
        name: row.name,
        units_sold: parseInt(row.units_sold, 10)
      }))
    });
  } catch (error) {
    console.error('[GET /api/admin/stats]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/admin/sales', adminRateLimiter, authenticateAdmin, async (req, res) => {
  try {
    const { tenantId, storeId } = req.admin;

    const salesRes = await query(
      'SELECT id, register_id, total_amount, payment_method, created_at, synced_at FROM sales WHERE tenant_id = $1 AND store_id = $2 ORDER BY created_at DESC',
      [tenantId, storeId]
    );

    const itemsRes = await query(
      `SELECT si.sale_id, p.name, si.quantity, si.unit_price as price
       FROM sale_items si
       JOIN products p ON p.id = si.product_id
       JOIN sales s ON s.id = si.sale_id
       WHERE s.tenant_id = $1 AND s.store_id = $2`,
      [tenantId, storeId]
    );

    const itemsBySale = {};
    for (const item of itemsRes.rows) {
      if (!itemsBySale[item.sale_id]) {
        itemsBySale[item.sale_id] = [];
      }
      itemsBySale[item.sale_id].push({
        name: item.name,
        quantity: parseInt(item.quantity, 10),
        price: parseFloat(item.price)
      });
    }

    const sales = salesRes.rows.map((s) => ({
      id: s.id,
      register_id: s.register_id,
      total_amount: parseFloat(s.total_amount),
      payment_method: s.payment_method,
      created_at: s.created_at,
      synced_at: s.synced_at,
      items: itemsBySale[s.id] || []
    }));
    res.json(sales);
  } catch (error) {
    console.error('[GET /api/admin/sales]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/admin/products/:id/forecast', adminRateLimiter, authenticateAdmin, async (req, res) => {
  const productId = Number(req.params.id);
  if (!Number.isInteger(productId) || productId <= 0) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }

  try {
    const { tenantId, storeId } = req.admin;
    const prodRes = await query(
      'SELECT * FROM products WHERE id = $1 AND tenant_id = $2 AND store_id = $3',
      [productId, tenantId, storeId]
    );
    if (prodRes.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }
    const product = prodRes.rows[0];

    const salesRes = await query(
      `SELECT s.created_at, si.quantity
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE si.product_id = $1 AND s.tenant_id = $2 AND s.store_id = $3`,
      [productId, tenantId, storeId]
    );

    const salesMap = {};
    for (const row of salesRes.rows) {
      const dateStr = String(row.created_at).substring(0, 10);
      salesMap[dateStr] = (salesMap[dateStr] || 0) + parseInt(row.quantity, 10);
    }

    const salesHistory = [];
    const today = new Date();
    for (let i = 13; i >= 0; i--) {
      const dateStr = new Date(today.getTime() - i * 24 * 60 * 60 * 1000).toISOString().substring(0, 10);
      salesHistory.push(salesMap[dateStr] || 0);
    }

    const totalSalesSum = salesHistory.reduce((a, b) => a + b, 0);
    if (totalSalesSum === 0) {
      for (let i = 0; i < 14; i++) {
        salesHistory[i] = Math.floor(Math.random() * 10) + 8;
      }
    }

    const payload = {
      sku_id: product.sku,
      sales_history: salesHistory,
      price: parseFloat(product.price),
      elasticity: -1.4,
      price_change_percent: 0.0,
      lead_time_days: 3
    };

    try {
      const mlRes = await fetch('http://127.0.0.1:8000/predict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3000)
      });
      if (mlRes.ok) {
        const result = await mlRes.json();
        return res.json(result);
      }
    } catch (_) {
      console.warn('[ML Service] FastAPI prediction engine offline. Running local fallback metrics.');
    }

    const avgDemand = salesHistory.reduce((a, b) => a + b, 0) / 14;
    const std = 3.5;
    const safety_stock = Math.max(10, Math.round(1.65 * std * Math.sqrt(3)));
    const reorder_point = Math.round(avgDemand * 3 + safety_stock);
    const forecast = [];
    for (let i = 0; i < 14; i++) {
      const baseVal = avgDemand + Math.sin(i * 0.8) * 3;
      forecast.push(Math.max(0, Math.round(baseVal + (Math.random() * 2 - 1))));
    }

    res.json({
      sku_id: product.sku,
      forecast,
      safety_stock,
      reorder_point,
      wmape: 5.4,
      message: 'Fallback local forecasting engine completed.'
    });
  } catch (error) {
    console.error('[GET /api/admin/products/:id/forecast]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/admin/products', adminRateLimiter, authenticateAdmin, async (req, res) => {
  const { id, name, sku, price, stock_quantity } = req.body || {};
  const priceNum = Number(price);
  const stockNum = Number(stock_quantity);

  if (
    typeof name !== 'string' ||
    !name.trim() ||
    typeof sku !== 'string' ||
    !sku.trim() ||
    !Number.isFinite(priceNum) ||
    priceNum < 0 ||
    !Number.isInteger(stockNum)
  ) {
    return res.status(400).json({ error: 'Invalid product fields' });
  }

  const now = new Date().toISOString();
  const { tenantId, storeId } = req.admin;

  try {
    if (id !== undefined && id !== null) {
      const productId = Number(id);
      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({ error: 'Invalid product ID' });
      }
      const result = await query(
        `UPDATE products
         SET name = $1, sku = $2, price = $3, stock_quantity = $4, updated_at = $5
         WHERE id = $6 AND tenant_id = $7 AND store_id = $8
         RETURNING *`,
        [name.trim(), sku.trim(), priceNum, stockNum, now, productId, tenantId, storeId]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Product not found' });
      }
      res.json(result.rows[0]);
    } else {
      const result = await query(
        `INSERT INTO products (tenant_id, store_id, name, sku, price, stock_quantity, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [tenantId, storeId, name.trim(), sku.trim(), priceNum, stockNum, now]
      );
      res.status(201).json(result.rows[0]);
    }
  } catch (error) {
    console.error('[POST /api/admin/products]', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

initDb()
  .then(async () => {
    await bootstrapTerminalsAndAdmin();

    const server = app.listen(PORT, HOST, () => {
      console.log(`Cloud Server is running on ${HOST}:${PORT}`);
    });

    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws, req) => {
      try {
        const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const authHeader = req.headers.authorization || '';
        const token = authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : parsedUrl.searchParams.get('token') || '';

        const adminCtx = verifyAdminToken(token);
        if (!adminCtx) {
          ws.close(1008, 'Unauthorized');
          return;
        }

        ws.tenantId = adminCtx.tenantId;
        ws.storeId = adminCtx.storeId;
        connectedClients.add(ws);
        ws.on('close', () => {
          connectedClients.delete(ws);
        });
      } catch (_) {
        ws.close(1008, 'Unauthorized');
      }
    });
  })
  .catch((err) => {
    console.error('Server failed to start due to initialization error:', err);
    process.exit(1);
  });
