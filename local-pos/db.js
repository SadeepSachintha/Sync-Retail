import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { hashSecret, bootstrapDevCredentials } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.NODE_ENV === 'test'
  ? ':memory:'
  : path.join(__dirname, 'data', 'local_pos.sqlite');

let dbConnection = null;

async function runIntegrityCheck(dbFilePath) {
  if (dbFilePath === ':memory:') return true;
  if (!fs.existsSync(dbFilePath)) return true;

  let tempDb = null;
  try {
    tempDb = await open({
      filename: dbFilePath,
      driver: sqlite3.Database
    });

    const result = await tempDb.get('PRAGMA integrity_check;');
    await tempDb.close();

    if (result && result.integrity_check === 'ok') {
      return true;
    }
    console.error(`[DATABASE WATCHDOG] Integrity check failed. Result: ${JSON.stringify(result)}`);
    return false;
  } catch (err) {
    console.error(`[DATABASE WATCHDOG] Failed to run integrity check: ${err.message}`);
    if (tempDb) {
      try { await tempDb.close(); } catch (e) {}
    }
    return false;
  }
}

export async function initializeLocalSchema(db) {
  await db.run('PRAGMA foreign_keys = ON;');

  await db.exec(`
    CREATE TABLE IF NOT EXISTS register_shifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      register_id TEXT NOT NULL,
      opening_float TEXT NOT NULL,
      closing_cash TEXT,
      actual_cash TEXT,
      discrepancy TEXT,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      status TEXT DEFAULT 'open'
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      sku TEXT UNIQUE NOT NULL,
      price REAL NOT NULL,
      stock_quantity INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      register_id TEXT NOT NULL,
      total_amount TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      created_at TEXT NOT NULL,
      synced INTEGER DEFAULT 0,
      synced_at TEXT,
      shift_id INTEGER REFERENCES register_shifts(id)
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id TEXT NOT NULL,
      product_id INTEGER NOT NULL,
      quantity TEXT NOT NULL,
      unit_price TEXT NOT NULL,
      FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id)
    );

    CREATE TABLE IF NOT EXISTS exchange_rates (
      currency TEXT PRIMARY KEY,
      rate REAL NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pos_operators (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('cashier', 'manager')),
      pin_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      seq INTEGER PRIMARY KEY,
      timestamp TEXT NOT NULL,
      register_id TEXT NOT NULL,
      store_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      details TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL,
      entry_hmac TEXT NOT NULL
    );

    CREATE TRIGGER IF NOT EXISTS audit_logs_no_update
      BEFORE UPDATE ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit_logs is append-only');
      END;

    CREATE TRIGGER IF NOT EXISTS audit_logs_no_delete
      BEFORE DELETE ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit_logs is append-only');
      END;
  `);
}

async function seedOperatorsIfEmpty(db) {
  const opCount = await db.get('SELECT COUNT(*) as count FROM pos_operators');
  if (opCount.count > 0) return;

  const isProd = process.env.NODE_ENV === 'production';
  let managerPin = process.env.POS_MANAGER_PIN;
  let cashierPin = process.env.POS_CASHIER_PIN;

  if (isProd) {
    if (!managerPin || managerPin.length < 6) {
      throw new Error(
        '[AUTH] FATAL: POS_MANAGER_PIN (min 6 chars) is required in production to bootstrap POS operators.'
      );
    }
  } else {
    const devCreds = bootstrapDevCredentials();
    managerPin = managerPin || devCreds?.posManagerPin;
    cashierPin = cashierPin || devCreds?.posCashierPin;
  }

  const now = new Date().toISOString();
  if (managerPin) {
    await db.run(
      `INSERT INTO pos_operators (username, role, pin_hash, active, failed_attempts, created_at, updated_at)
       VALUES (?, 'manager', ?, 1, 0, ?, ?)`,
      ['manager', hashSecret(managerPin), now, now]
    );
  }
  if (cashierPin) {
    await db.run(
      `INSERT INTO pos_operators (username, role, pin_hash, active, failed_attempts, created_at, updated_at)
       VALUES (?, 'cashier', ?, 1, 0, ?, ?)`,
      ['cashier', hashSecret(cashierPin), now, now]
    );
  }
}

export async function getDb() {
  if (dbConnection) return dbConnection;

  const dataDir = path.join(__dirname, 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }

  // Watchdog Health Check
  if (dbPath !== ':memory:' && fs.existsSync(dbPath)) {
    const isHealthy = await runIntegrityCheck(dbPath);
    if (!isHealthy) {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const corruptedPath = dbPath + `.corrupted-${timestamp}`;
      console.warn(`[DATABASE WATCHDOG] Database corruption detected! Isolating corrupted database file to: ${corruptedPath}`);
      try {
        fs.renameSync(dbPath, corruptedPath);
      } catch (renameErr) {
        console.error(`[DATABASE WATCHDOG] Failed to isolate corrupted database: ${renameErr.message}`);
      }
    }
  }

  dbConnection = await open({
    filename: dbPath,
    driver: sqlite3.Database
  });

  await initializeLocalSchema(dbConnection);

  // Seed default exchange rates (relative to native LKR)
  try {
    const now = new Date().toISOString();
    await dbConnection.run("INSERT OR IGNORE INTO exchange_rates (currency, rate, updated_at) VALUES ('LKR', 1.0, ?)", [now]);
    await dbConnection.run("INSERT OR IGNORE INTO exchange_rates (currency, rate, updated_at) VALUES ('USD', 300.0, ?)", [now]);
    await dbConnection.run("INSERT OR IGNORE INTO exchange_rates (currency, rate, updated_at) VALUES ('EUR', 330.0, ?)", [now]);
    await dbConnection.run("INSERT OR IGNORE INTO exchange_rates (currency, rate, updated_at) VALUES ('GBP', 390.0, ?)", [now]);
  } catch (e) {
    console.error("Error seeding default exchange rates:", e);
  }

  // Migrate sales column if DB was already created in previous runs
  try {
    await dbConnection.run('ALTER TABLE sales ADD COLUMN shift_id INTEGER REFERENCES register_shifts(id);');
    console.log("Database schema successfully altered to include shift_id.");
  } catch (e) {
    // Column already exists, safe to ignore
  }

  await seedOperatorsIfEmpty(dbConnection);

  // Seed initial products if DB is empty
  const count = await dbConnection.get('SELECT COUNT(*) as count FROM products');
  if (count.count === 0) {
    const now = new Date().toISOString();
    const initialProducts = [
      { id: 1, name: "Organic Coffee Beans (500g)", sku: "COF-ORG-500", price: 15.99, stock_quantity: 50, updated_at: now },
      { id: 2, name: "Handcrafted Wooden Souvenir", sku: "SOU-WDN-01", price: 24.50, stock_quantity: 30, updated_at: now },
      { id: 3, name: "Reusable Bamboo Water Bottle", sku: "BOT-BAM-01", price: 18.00, stock_quantity: 40, updated_at: now },
      { id: 4, name: "Local Rainforest Honey", sku: "HNY-LCL-250", price: 12.50, stock_quantity: 60, updated_at: now },
      { id: 5, name: "Eco-Friendly Sunscreen SPF 50", sku: "SUN-ECO-50", price: 22.00, stock_quantity: 25, updated_at: now },
      { id: 6, name: "Artisan Woven Beach Tote", sku: "BAG-ART-01", price: 35.00, stock_quantity: 15, updated_at: now }
    ];

    for (const p of initialProducts) {
      await dbConnection.run(
        'INSERT INTO products (id, name, sku, price, stock_quantity, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [p.id, p.name, p.sku, p.price, p.stock_quantity, p.updated_at]
      );
    }
    console.log("Local SQLite database seeded successfully!");
  }

  return dbConnection;
}
