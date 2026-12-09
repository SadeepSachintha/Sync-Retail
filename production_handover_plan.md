# Sync Retail POS - Production Handover Plan
### *A Product of [SS Labz](https://ss-labz.pages.dev/)*

This document outlines the deployment architecture, configuration guidelines, security rules, and backup policies required to promote the **Sync Retail POS** system from a local development environment to production hosting.

---

## 1. Production Hosting Architecture

```mermaid
graph TD
    subgraph Local Registers [On-Premises Hardware]
        POS_Client1[POS Register REG-01: SQLite]
        POS_Client2[POS Register REG-02: SQLite]
    end

    subgraph Cloud Infrastructure [Render + Neon Cloud]
        Cloud_API[Render: Cloud Central API] <--> Cloud_Dashboard[Cloud Web Dashboard]
        Cloud_API <--> Cloud_DB[(Neon: Serverless PostgreSQL DB)]
    end

    Local_Registers -- Sync over HTTPS + Bearer/HMAC-SHA256 --> Cloud_API
```

### A. Central Cloud Database: Neon (Serverless PostgreSQL)
- **Service**: Serverless Postgres 15 database hosted on [Neon.tech](https://neon.tech).
- **Migration Action**: In production, the SQLite database fallback inside the Cloud Server is disabled. The application requires a connection to Neon.
- **Connection Rule**: SSL connection mode is required (`sslmode=require`).

### B. Central Cloud Server: Render (Web Service)
- **Service**: Node.js Express server hosted on [Render](https://render.com).
- **Domain**: Assigned public endpoint (e.g., `https://sync-retail-cloud.onrender.com`).
- **Environment**: Containerized node environment.

### C. Local POS Terminals: Local Hardware
- **Service**: Installed on local registers (PCs, Raspberry Pi, or POS hardware terminals) running locally on port 3000.
- **Database**: SQLite database file located in `/app/data/local_pos.sqlite` (persisted in a local directory volume).
- **Cloud Pointer**: Configured to sync with the Render public endpoint (`CLOUD_SERVER_URL=https://sync-retail-cloud.onrender.com`).

---

## 2. Environment Configurations (.env templates)

### A. Local POS Register Client Configuration
Create `.env` inside `local-pos/` (see `local-pos/.env.example`):
```ini
PORT=3000
HOST=127.0.0.1
NODE_ENV=production
TENANT_ID=tenant-default
STORE_ID=store-01
REGISTER_ID=REG-01
CLOUD_SERVER_URL=https://sync-retail-cloud.onrender.com
# Generate unique 32-byte hex keys via: openssl rand -hex 32
REGISTER_API_KEY=<GENERATE_WITH_OPENSSL_RAND_HEX_32>
SYNC_HMAC_SECRET=<GENERATE_WITH_OPENSSL_RAND_HEX_32>
# Secret key used to derive AES-256-GCM + HKDF subkeys (or set LOCAL_DB_KEY_SOURCE=keychain)
LOCAL_DB_KEY=<GENERATE_WITH_OPENSSL_RAND_HEX_32>
POS_MANAGER_PIN=<MIN_6_CHAR_MANAGER_PIN>
```

### B. Central Cloud Server Configuration
Create `.env` inside `cloud-server/` (see `cloud-server/.env.example`):
```ini
PORT=4000
HOST=0.0.0.0
NODE_ENV=production

# Neon Connection String URI (sslmode=require strictly enforced)
NEON_DATABASE_URL=postgresql://<user>:<password>@<ep-host>.us-east-2.aws.neon.tech/<db>?sslmode=require

# Terminal & Admin Security Tokens (generate via: openssl rand -hex 32)
TENANT_ID=tenant-default
STORE_ID=store-01
REGISTER_ID=REG-01
REGISTER_API_KEY=<GENERATE_WITH_OPENSSL_RAND_HEX_32>
SYNC_HMAC_SECRET=<GENERATE_WITH_OPENSSL_RAND_HEX_32>
ADMIN_API_KEY=<GENERATE_WITH_OPENSSL_RAND_HEX_32>
```

---

## 3. Database Migration & Initialization Sequence

1. **Deploy Neon Instance**: Create the database instance and retrieve the credentials.
2. **First-time Deployment Boot**: When the Cloud Server container launches on Render, it executes `initDb()` on startup:
   - Connects to Postgres (strict TLS `sslmode=require`).
   - Runs table schemas dynamically (`terminals`, `sync_nonces`, `products`, `sales`, `sale_items`).
   - Registers configured terminal credentials and seeds the core catalog list if products are empty.
3. **Register Boot**: When the Local POS server starts, it initializes its local SQLite schema:
   - Creates `users`, `products`, `sales`, `sale_items`, `register_shifts`, and tamper-evident `audit_logs` tables (with `UPDATE`/`DELETE` abort triggers).
   - Seeds Argon2id-hashed operator PINs and the local catalog.
   - Performs a signed synchronization handshake to fetch the latest catalog prices and names from the cloud server.

---

## 4. Production Security Protocol

To safeguard transactional API endpoints in public cloud deployments, implement the following filters:

- **HTTPS Traffic**: Enforce TLS (`https://` for `CLOUD_SERVER_URL` and `sslmode=require` on `NEON_DATABASE_URL`) for all synchronization and database connections.
- **Per-Terminal Bearer + HMAC-SHA256 & Replay Protection**: Cloud `/api/sync/*` endpoints require `Authorization: Bearer <token>`, `X-Register-Id`, `X-Sync-Timestamp` (±5m window), `X-Sync-Nonce` (single-use tracked in `sync_nonces`), and `X-Sync-Signature` (HMAC-SHA256 over method, URL, timestamp, nonce, and body SHA-256).
- **Strict Tenant & Store Isolation**: Cloud queries and stock updates scope every batch to the authenticated terminal's `tenant_id` and `store_id` from the `terminals` table, rejecting cross-tenant/cross-store spoofing with `403 Forbidden`.
- **Transaction Idempotency**: All sales uploaded by registers carry local UUIDs checked per `(id, tenant_id, store_id)`.
- **Local SQLite Authenticated Encryption (AES-256-GCM + AAD)**: Financial totals, payment methods, line-item quantities, unit prices, and shift floats are encrypted at rest using AES-256-GCM with unique random 96-bit IVs, per-column/row AAD, and HKDF-SHA256 subkeys derived from OS Keychain or `LOCAL_DB_KEY`. Tampering throws `IntegrityError` (fail-closed).
- **Argon2id Operator Auth & Tamper-Evident Audit Logs**: Cashier/Manager PINs are hashed with Argon2id (64 MiB, 3 passes) with 5-attempt lockout, and offline operations are recorded in an append-only, hash-chained, HMAC-authenticated `audit_logs` table protected by SQLite `UPDATE`/`DELETE` abort triggers.
- **Database Integrity Health Watchdog**: Edge registers automatically audit their local databases on start using `PRAGMA integrity_check`.
- **Dependency & Secret Hygiene**: Both `local-pos` and `cloud-server` lockfiles are audited (`npm audit`) and pinned with security overrides (`tar`, `minimatch`, `sqlite3@^6.0.1`). `.gitignore` excludes `node_modules/`, `.env*`, `*.sqlite*`, and local key/credential files.

---

## 5. Conflict Resolution & Inventory Reconciliation

- **Inventory Deductions**: Stock deductions are processed on the Cloud server when a transaction is synced.
- **Out-of-Stock Overdrafts**: If an offline sale is synced and the item has since become out-of-stock on the cloud database, the transaction is **still accepted** (refusing finalized cash/card transactions made offline is not possible). The product stock level is decremented below 0 (negative stock) and flagged as "Overdraft" in the dashboard logs for manual warehouse reconciliation.
- **Catalog Synchronization (Incremental Delta Replication)**: The local register client queries the cloud catalog `/api/sync/catalog` passing `?since=MAX_TIMESTAMP`. Pulls and updates only changed products to reduce network overhead. To avoid overriding local stock deductions of offline sales that haven't synced yet, the local POS client computes:
  `local_stock = cloud_stock - (sum of product quantities in unsynced local sales)`
  before saving catalog stock counts back to SQLite (decrypting quantities in memory dynamically to run inventory checks).
- **Multi-Currency Transactions**: While edge registers calculate and display subtotals in foreign currencies (USD, EUR, GBP) using synchronized exchange rate sheets, transactions are synchronized with the cloud using the base LKR currency amounts. Exchange rates are fetched from the cloud server (`GET /api/sync/exchange-rates`) on a background schedule.

---

## 6. Disaster Recovery & Backup Plan

### A. Local POS registers (Offline Database)
- **Local SQLite File Backup**: Set up a daily cron script on the register machine to make copy snapshots of `/app/data/local_pos.sqlite` to an external backup storage device (e.g., SD card or secondary hard drive).
- **SQLite Storage Auto-Purge & Compaction**: To prevent edge registers from exhausting storage space, the application automatically purges synced transaction sales older than `PURGE_THRESHOLD_DAYS` (default 30) from SQLite and runs `VACUUM` disk compaction after sync cycles and shift closures.
- **Rebuilding Terminal**: If terminal hardware fails:
  1. Replace the PC.
  2. Install Node, clone the POS register code, and run `npm run install-all` (or `npm install` inside `local-pos/`).
  3. Restore `.env` with the terminal's `TENANT_ID`, `STORE_ID`, `REGISTER_ID`, `CLOUD_SERVER_URL`, `REGISTER_API_KEY`, `SYNC_HMAC_SECRET`, `LOCAL_DB_KEY`, and `POS_MANAGER_PIN`.
  4. Start the service. It will pull the entire product catalog from the cloud server and initialize a fresh SQLite file.

### B. Cloud Database (Postgres)
- **Neon Point-in-Time Recovery**: Neon supports automatic hourly backups. In case of database corruption:
  1. Go to Neon console.
  2. Restore to a snapshot state prior to corruption.
  3. All registers will automatically re-attempt syncing any transactions that failed or were lost during recovery since their local SQLite tables retain `synced = 0` status logs for unacknowledged checkouts.
