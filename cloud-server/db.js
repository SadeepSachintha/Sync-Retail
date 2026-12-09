import pg from 'pg';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export let pool = null;
export let useSqlite = false;
let sqliteDb = null;

const VALID_STRICT_SSLMODES = new Set(['require', 'verify-ca', 'verify-full']);
const WEAK_DB_PASSWORDS = new Set(['postgres_pass', 'postgres', 'password', 'changeme', 'change_me']);

function isLocalHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/**
 * Validate TLS and secret hygiene for Neon / PostgreSQL connection configuration.
 * Throws if a Neon or production connection lacks sslmode=require (or stronger).
 */
export function validatePostgresTlsConfig(env = process.env) {
  const isProd = env.NODE_ENV === 'production';
  const rawUrl = env.NEON_DATABASE_URL || env.DATABASE_URL;

  if (rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('[DB] Invalid NEON_DATABASE_URL / DATABASE_URL format');
    }

    const hostname = parsed.hostname.toLowerCase();
    const isNeon = hostname.endsWith('.neon.tech');
    const sslmode = (parsed.searchParams.get('sslmode') || '').toLowerCase();

    if (isNeon || isProd || !isLocalHostname(hostname)) {
      if (!VALID_STRICT_SSLMODES.has(sslmode)) {
        throw new Error(
          `[DB] TLS required: PostgreSQL URL for '${hostname}' must specify sslmode=require (got '${sslmode || 'none'}')`
        );
      }
      return {
        connectionString: rawUrl,
        ssl: { rejectUnauthorized: true }
      };
    }

    return {
      connectionString: rawUrl,
      ssl: VALID_STRICT_SSLMODES.has(sslmode) ? { rejectUnauthorized: true } : false
    };
  }

  if (env.DB_HOST) {
    const hostname = env.DB_HOST.trim().toLowerCase();
    const password = env.DB_PASSWORD;
    const allowInsecureLocal = env.DB_ALLOW_INSECURE_LOCAL === 'true';

    if (!password) {
      throw new Error('[DB] DB_PASSWORD is required when DB_HOST is configured');
    }
    if (isProd && WEAK_DB_PASSWORDS.has(password.toLowerCase())) {
      throw new Error('[DB] Refusing weak/default DB_PASSWORD in production');
    }

    const isNeon = hostname.endsWith('.neon.tech');
    const requireTls = isNeon || isProd || (!isLocalHostname(hostname) && !allowInsecureLocal);

    return {
      host: env.DB_HOST,
      port: parseInt(env.DB_PORT || '5432', 10),
      user: env.DB_USER || 'postgres',
      password,
      database: env.DB_NAME || 'sync_retail_cloud',
      ssl: requireTls ? { rejectUnauthorized: true } : false
    };
  }

  if (isProd) {
    throw new Error(
      '[DB] FATAL: NEON_DATABASE_URL (with sslmode=require) or DB_HOST is required in production'
    );
  }

  return null;
}

export function buildPostgresPoolConfig(env = process.env) {
  return validatePostgresTlsConfig(env);
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function query(text, params) {
  if (useSqlite) {
    const sqliteQuery = text.replace(/\$\d+/g, '?');
    const isQuery = /^\s*select\b|\breturning\b/i.test(sqliteQuery);
    if (isQuery) {
      const rows = await sqliteDb.all(sqliteQuery, params || []);
      return { rows, rowCount: rows.length };
    }
    const result = await sqliteDb.run(sqliteQuery, params || []);
    return { rows: [], lastID: result.lastID, changes: result.changes, rowCount: result.changes };
  }
  return await pool.query(text, params);
}

export async function getTransactionClient() {
  if (useSqlite) {
    return {
      query: (text, params) => query(text, params),
      release: () => {}
    };
  }
  return await pool.connect();
}

export async function initDb() {
  const isProd = process.env.NODE_ENV === 'production';
  const pgConfig = buildPostgresPoolConfig(process.env);
  let pgConnected = false;

  if (pgConfig) {
    pool = new Pool(pgConfig);
    let retries = 3;
    while (retries > 0) {
      try {
        console.log(`Connecting to PostgreSQL... (Retries left: ${retries})`);
        const client = await pool.connect();
        client.release();
        console.log('Connected to PostgreSQL successfully!');
        pgConnected = true;
        break;
      } catch (err) {
        console.error('Failed to connect to Postgres. Retrying in 2 seconds...', err.message);
        retries--;
        await delay(2000);
      }
    }

    if (!pgConnected && isProd) {
      throw new Error('[DB] FATAL: PostgreSQL connection failed in production (SQLite fallback disabled)');
    }
  }

  if (pgConnected) {
    useSqlite = false;
    await initPostgresSchema();
  } else {
    console.log('\n[DEV MODE] PostgreSQL not configured or unreachable. Using local SQLite database for Cloud Central.\n');
    useSqlite = true;
    await initSqliteSchema();
  }

  await seedProductsIfEmpty();
}

async function initPostgresSchema() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL DEFAULT 'tenant-default',
        store_id VARCHAR(64) NOT NULL DEFAULT 'store-01',
        name VARCHAR(100) NOT NULL,
        sku VARCHAR(50) UNIQUE NOT NULL,
        price NUMERIC(10, 2) NOT NULL,
        stock_quantity INTEGER NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sales (
        id UUID PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL DEFAULT 'tenant-default',
        store_id VARCHAR(64) NOT NULL DEFAULT 'store-01',
        register_id VARCHAR(50) NOT NULL,
        total_amount NUMERIC(10, 2) NOT NULL,
        payment_method VARCHAR(50) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL,
        synced_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sale_items (
        id SERIAL PRIMARY KEY,
        sale_id UUID NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id),
        quantity INTEGER NOT NULL,
        unit_price NUMERIC(10, 2) NOT NULL
      );

      CREATE TABLE IF NOT EXISTS terminals (
        register_id VARCHAR(64) PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        store_id VARCHAR(64) NOT NULL,
        token_hash VARCHAR(64) NOT NULL,
        hmac_secret VARCHAR(128) NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sync_nonces (
        register_id VARCHAR(64) NOT NULL,
        nonce VARCHAR(128) NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY (register_id, nonce)
      );

      ALTER TABLE products ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(64) NOT NULL DEFAULT 'tenant-default';
      ALTER TABLE products ADD COLUMN IF NOT EXISTS store_id VARCHAR(64) NOT NULL DEFAULT 'store-01';
      ALTER TABLE sales ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(64) NOT NULL DEFAULT 'tenant-default';
      ALTER TABLE sales ADD COLUMN IF NOT EXISTS store_id VARCHAR(64) NOT NULL DEFAULT 'store-01';
    `);
  } finally {
    client.release();
  }
}

async function ensureSqliteColumn(tableName, columnName, definition) {
  const cols = await sqliteDb.all(`PRAGMA table_info(${tableName})`);
  if (!cols.some((c) => c.name === columnName)) {
    await sqliteDb.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

async function initSqliteSchema() {
  const dataDir = path.join(__dirname, 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }

  const sqliteDbPath = process.env.NODE_ENV === 'test'
    ? ':memory:'
    : path.join(dataDir, 'cloud_central.sqlite');

  sqliteDb = await open({
    filename: sqliteDbPath,
    driver: sqlite3.Database
  });

  await sqliteDb.run('PRAGMA foreign_keys = ON;');

  await sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL DEFAULT 'tenant-default',
      store_id TEXT NOT NULL DEFAULT 'store-01',
      name TEXT NOT NULL,
      sku TEXT UNIQUE NOT NULL,
      price REAL NOT NULL,
      stock_quantity INTEGER NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'tenant-default',
      store_id TEXT NOT NULL DEFAULT 'store-01',
      register_id TEXT NOT NULL,
      total_amount REAL NOT NULL,
      payment_method TEXT NOT NULL,
      created_at TEXT NOT NULL,
      synced_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS terminals (
      register_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      store_id TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      hmac_secret TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_nonces (
      register_id TEXT NOT NULL,
      nonce TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (register_id, nonce)
    );
  `);

  await ensureSqliteColumn('products', 'tenant_id', "TEXT NOT NULL DEFAULT 'tenant-default'");
  await ensureSqliteColumn('products', 'store_id', "TEXT NOT NULL DEFAULT 'store-01'");
  await ensureSqliteColumn('sales', 'tenant_id', "TEXT NOT NULL DEFAULT 'tenant-default'");
  await ensureSqliteColumn('sales', 'store_id', "TEXT NOT NULL DEFAULT 'store-01'");
}

async function seedProductsIfEmpty() {
  const productCountResult = await query('SELECT COUNT(*) as count FROM products');
  const count = parseInt(productCountResult.rows[0].count, 10);

  if (count === 0) {
    const now = new Date().toISOString();
    const initialProducts = [
      { id: 1, name: 'Organic Coffee Beans (500g)', sku: 'COF-ORG-500', price: 15.99, stock_quantity: 50 },
      { id: 2, name: 'Handcrafted Wooden Souvenir', sku: 'SOU-WDN-01', price: 24.50, stock_quantity: 30 },
      { id: 3, name: 'Reusable Bamboo Water Bottle', sku: 'BOT-BAM-01', price: 18.00, stock_quantity: 40 },
      { id: 4, name: 'Local Rainforest Honey', sku: 'HNY-LCL-250', price: 12.50, stock_quantity: 60 },
      { id: 5, name: 'Eco-Friendly Sunscreen SPF 50', sku: 'SUN-ECO-50', price: 22.00, stock_quantity: 25 },
      { id: 6, name: 'Artisan Woven Beach Tote', sku: 'BAG-ART-01', price: 35.00, stock_quantity: 15 }
    ];

    for (const p of initialProducts) {
      await query(
        'INSERT INTO products (id, tenant_id, store_id, name, sku, price, stock_quantity, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [p.id, 'tenant-default', 'store-01', p.name, p.sku, p.price, p.stock_quantity, now]
      );
    }
    console.log(`Central Cloud database products seeded successfully! (Database: ${useSqlite ? 'SQLite' : 'Postgres'})`);
  }
}
