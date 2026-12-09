# Sync Retail POS System
### *A Product of [SS Labz](https://ss-labz.pages.dev/)*

An **"Air-Gap Friendly"** Point of Sale (POS) register architecture designed for retail shops, eco-lodges, or remote island resorts that suffer from unreliable or intermittent internet connectivity. 

The system operates 100% locally and offline using an embedded SQLite database, queuing transactions, and automatically synchronizing them with a central PostgreSQL cloud server (with a smart local SQLite fallback) the moment connection is restored.

This project is enhanced with enterprise-grade register drawers, printer formatting, and barcode scanning utilities.

---

## High-Fidelity POS Enhancements

1. **Register Shift Gate & Reconcile Drawer**:
   - Blocks register checkout until cashiers input an opening cash float.
   - Summarizes cash, credit card, and mobile QR sales.
   - Closing a shift triggers expected cash balance calculations, shortages/overages, and prompts a print-ready reconciliation audit report.
2. **Audio Synthesizer scan cues**:
   - Synthesizes clean sound frequencies using the HTML5 Web Audio API (no external file dependencies):
     - `success`: Waveform confirmation scan beep (cart add/checkout success).
     - `error`: Warning buzz tone (unopened shift or offline error warnings).
     - `trash`: Frequency-sweeping triangle wave (cart list clears).
3. **Cart-Level Discount Engine**:
   - Supports deduction adjustments as either percentages (`%`) or fixed values (`Rs.`), recalculating subtotals, VAT tax, and grand totals.
4. **Code39 Vector Barcode Sticker Generator**:
   - Renders alphanumeric vector SVG Code39 barcodes client-side without third-party API dependencies.
   - Toggles layouts to print a single sticker label or a sheet of 30 stickers (A4 grid).
5. **Printer-Friendly CSS Overrides**:
   - High-contrast black-and-white print media sheets hide viewport containers (navigation sidebar, product grids, search inputs) to isolate and print thermal receipts, shift audits, and barcode sheets.
6. **Smart SKU Autocomplete & Zero-State Lookup**:
   - Offers real-time name/SKU autocomplete dropdowns with key listener controls (arrows + enter checkout).
   - Clicking an empty search bar displays the top 5 in-stock products as rapid checkout recommendations.
7. **Sri Lankan Rupee (LKR) localization**:
   - Formats all currencies throughout register panels, receipts, and the cloud admin aggregator dashboard in **Rs. / LKR**.
8. **Hardware Barcode Scanner Integration (Keyboard Emulation)**:
   - Buffers keystroke events occurring at sub-40ms intervals globally to intercept laser scans client-side, bypassing manual textbox input handlers.
9. **Live WebSockets Dashboard Push**:
   - Synchronizes transaction handshakes in real time. Sales synched from POS registers are pushed to cloud dashboards instantly with indigo glow flash animations and updated KPI calculations.
10. **Incremental Catalog Sync**:
    - Replicates catalog modifications using vector timestamp checks. Register clients request only products updated since the maximum local catalog version, reducing network transfer overhead.
11. **Predictive AI Restock Alerts (FastAPI ML forecasting)**:
    - Bridges cloud inventory aggregates with a FastAPI forecasting regressor model. Displays glowing restock indicator status badges (*Safety Alert*, *Reorder Suggested*, *Healthy*) and dynamically draws SVG line charts showing 14-day forecasts.
12. **Local Database Authenticated Encryption (AES-256-GCM + AAD)**:
    - Encrypts sales figures, payment methods, cart items, and shift float variables at rest in SQLite using AES-256-GCM with unique 96-bit IVs, per-column/row AAD, and HKDF-SHA256 subkeys derived from OS Keychain or `LOCAL_DB_KEY` (fail-closed on tampering).
13. **Cross-Tab Settings Broadcast (HTML5 BroadcastChannel)**:
    - Automatically synchronizes adjustments made in setting tabs (VAT tax rate slider, synthesizer waveform selections), active register shifts, and network toggles across all open register browser tabs.
14. **SQLite Database Auto-Purge & Compaction**:
    - Periodically deletes historical synced transactions and associated line items, running `VACUUM` to physically release unused database disk pages on edge terminals.
15. **Multi-Currency Offline Cashier Assistant**:
    - Preloads exchange rate sheets, calculates foreign currency equivalents dynamically, embeds an active cash drawer exchange converter, and prints converted payment logs.
16. **Database Integrity Health Watchdog**:
    - Performs database health checks via `PRAGMA integrity_check` on boot. If corruption is found, it isolates the corrupt database and initializes a fresh database synced from the Cloud to prevent cashier downtime.
17. **Sound Synthesizer Audio Customizer**:
    - Provides sliders to configure synthesizer pitch, volume, and playback durations, broadcasting adjustments instantly to all active tabs.
18. **Role-Based POS Operator Auth (Argon2id + Lockout)**:
    - Enforces Cashier and Manager PIN authentication hashed with Argon2id (64 MiB, 3 passes; scrypt fallback on older Node runtimes), 5-attempt lockout (5 min), and signed 8-hour session tokens.
19. **Tamper-Evident Offline Audit Log**:
    - Records local terminal actions in an append-only, SHA-256 hash-chained, HMAC-authenticated `audit_logs` table protected by SQLite `UPDATE`/`DELETE` abort triggers.
20. **Per-Terminal Signed Cloud Sync & Tenant Isolation**:
    - Authenticates `/api/sync/*` requests with per-terminal Bearer tokens, HMAC-SHA256 request signatures (`X-Sync-Signature`), ±5m timestamps (`X-Sync-Timestamp`), and single-use nonces (`X-Sync-Nonce`), scoped strictly to each terminal's `tenant_id` and `store_id`.
    - Protects Cloud Admin dashboard/API endpoints with `ADMIN_API_KEY`.

---

## System Architecture

```mermaid
graph TD
    subgraph Local POS Client [port 3000]
        POS_UI[HTML/CSS/JS Glassmorphic POS] <--> POS_API[Express.js Server + Argon2id RBAC]
        POS_API <--> Local_DB[(SQLite - AES-256-GCM + Audit Chain)]
        POS_API -- Sync Loop (5s) --> Sync_Manager[Signed Sync Manager]
    end

    subgraph Central Cloud [port 4000]
        Cloud_API[Express.js Cloud Server + HMAC/Tenant Auth] <--> Cloud_DB[(Postgres DB / SQLite Fallback)]
        Cloud_Dashboard[HTML/CSS/JS Admin Dashboard] <--> Cloud_API
    end

    Sync_Manager -- Bearer + HMAC-SHA256 Sync --> Cloud_API
    Cloud_API -- Authenticated WebSocket Push --> Cloud_Dashboard
```

---

## Project Structure

```text
├── local-pos/               # Local register instance application
│   ├── data/                # SQLite database persistence (gitignored)
│   ├── public/              # POS Frontend assets (glassmorphic theme)
│   ├── auth.js              # Argon2id PIN hashing, RBAC, lockout & sessions
│   ├── auditLog.js          # Hash-chained, HMAC-authenticated audit log
│   ├── crypto.js            # AES-256-GCM + AAD & HKDF-SHA256 encryption module
│   ├── db.js                # SQLite schema (users, shifts, sales, products, audit_logs)
│   ├── syncSigner.js        # Per-terminal Bearer + HMAC-SHA256 sync header signer
│   ├── server.js            # Express API & shift/sync manager endpoints
│   ├── .env.example         # Local POS environment variable template
│   └── Dockerfile           # Hardened node:24-slim non-root container setup
│
├── cloud-server/            # Central database aggregator
│   ├── data/                # Fallback SQLite db storage (gitignored)
│   ├── public/              # Admin reporting dashboard
│   ├── auth.js              # Terminal Bearer/HMAC/replay verification & Admin API auth
│   ├── db.js                # Postgres DB wrapper (strict TLS) with SQLite dev fallback
│   ├── server.js            # Ingestion endpoints, WebSocket push & admin analytics
│   ├── .env.example         # Cloud server environment variable template
│   └── Dockerfile           # Hardened node:24-slim non-root container setup
│
├── scripts/
│   ├── test-sync.js         # E2E sync and shift gate verification test
│   ├── test-scanner.js      # Timing-based barcode emulation validator
│   ├── test-incremental.js  # Catalog delta replication validator
│   ├── test-encryption.js   # Raw database encryption-at-rest auditor
│   ├── test-compaction.js   # SQLite storage auto-purge & vacuum compiler
│   ├── test-currency.js     # Multi-currency conversion & exchange calculator validator
│   ├── test-watchdog.js     # Database corruption diagnostics and self-healing validator
│   ├── test-synth.js        # Sound synthesizer DOM configuration auditor
│   └── test-security.js     # Full security audit (GCM/AAD, Argon2id, HMAC, replay, tenant isolation)
│
├── docker-compose.yml       # Orchestrates local client, cloud server, and Postgres DB
├── .gitignore               # Excludes node_modules, sqlite dbs, logs, env, and credential files
├── package.json             # Workspace-level helper scripts
├── production_handover_plan.md # Handover architecture, security protocol & disaster recovery
└── saas_tenant_architecture.md # SaaS Multi-Tenant & Multi-Outlet Architecture Guide
```

---

## Getting Started (Standalone Host Execution)

### 1. Install Dependencies
`node_modules/` is excluded from git via `.gitignore`, so install dependencies for both services from the root workspace after cloning:
```bash
npm run install-all
```

### 2. Start Cloud Server
In a terminal, run:
```bash
npm run cloud-server:start
```
*The cloud database will automatically fall back to SQLite if PostgreSQL is unavailable.*

### 3. Start Local POS Server
In a separate terminal, run:
```bash
npm run local-pos:start
```

### 4. Open Interfaces
- **POS Register Client**: [http://localhost:3000](http://localhost:3000)
- **Cloud Central Dashboard**: [http://localhost:4000](http://localhost:4000)

> **Local Dev Credentials:** When running outside `NODE_ENV=production`, the servers automatically generate a gitignored `.dev-sync-credentials.json` (mode `0600`) in the workspace root containing random `registerApiKey`, `syncHmacSecret`, `adminApiKey`, `posManagerPin`, and `posCashierPin` values. For production or Docker Compose, copy [local-pos/.env.example](local-pos/.env.example) and [cloud-server/.env.example](cloud-server/.env.example) and generate 32-byte secrets with `openssl rand -hex 32`.

### Docker Compose Execution
Create a root `.env` with `POSTGRES_PASSWORD`, `REGISTER_API_KEY`, `SYNC_HMAC_SECRET`, `ADMIN_API_KEY`, `LOCAL_DB_KEY`, and `POS_MANAGER_PIN`, then run:
```bash
npm run docker:up
```
Both containers build from hardened `node:24-slim` images running as the non-root `node` user and bind to `127.0.0.1` by default.

---

## Running Integration Diagnostics

We have provided several automated validation suites to test the advanced architecture enhancements. 

### 1. Shift Reconciliation & Sync Audit
Ensures shifting flows are blocked before cash initialization, aggregates transactions offline, and uploads them successfully upon connection restoration:
```bash
node scripts/test-sync.js
```

### 2. Barcode Keystroke Emulation
Validates keyboard events generated under 40ms globally are correctly intercepted:
```bash
node scripts/test-scanner.js
```

### 3. Catalog Delta Incremental Sync
Validates vector clock parameters fetch only changed catalog rows, showing zero-bandwidth when already synchronized:
```bash
node scripts/test-incremental.js
```

### 4. Database-At-Rest Encryption
Directly audits raw SQLite binary files to assert transaction records are stored as encrypted ciphers that fail numerical parsing:
```bash
cd local-pos
NODE_PATH=node_modules node ../scripts/test-encryption.js
# Windows PowerShell: $env:NODE_PATH="node_modules"; node ../scripts/test-encryption.js
```

### 5. SQLite Storage Auto-Purge & Compaction
Validates that synced transactions older than the threshold are automatically deleted and space reclaimed on disk:
```bash
cd local-pos
NODE_PATH=node_modules node ../scripts/test-compaction.js
# Windows PowerShell: $env:NODE_PATH="node_modules"; node ../scripts/test-compaction.js
```

### 6. Multi-Currency Offline Cashier Assistant
Validates currency exchange preloads in SQLite and verifies conversion calculations:
```bash
node scripts/test-currency.js
```

### 7. Database Integrity Health Watchdog
Simulates database corruption by injecting garbage bytes, restarts the server, and asserts that the corruption is isolated and recovered via delta syncs:
1. Kill the active local-pos server process.
2. Inject corruption:
   ```bash
   node -e "require('fs').writeFileSync('local-pos/data/local_pos.sqlite', 'CORRUPT_BYTES')"
   ```
3. Restart the local POS server (`npm run local-pos:start`).
4. Run diagnostics:
   ```bash
   node scripts/test-watchdog.js
   ```

### 8. Sound Synthesizer DOM Configurations
Validates the presence of synth pitch, volume, duration controls, and test triggers inside the HTML client:
```bash
node scripts/test-synth.js
```

### 9. Comprehensive Security Audit & Verification Suite
Validates AES-256-GCM + AAD encryption, Argon2id PIN hashing and lockout, tamper-evident audit log chains, Neon TLS enforcement, Bearer/HMAC/replay sync protection, tenant isolation, and client bundle secret scanning:
```bash
cd local-pos
NODE_PATH=node_modules node ../scripts/test-security.js
# Windows PowerShell: $env:NODE_PATH="node_modules"; node ../scripts/test-security.js
```

---

## Dependency Security & Maintenance

Both `local-pos` and `cloud-server` maintain lockfiles audited to **0 known vulnerabilities** (`sqlite3@^6.0.1`, patched transitive Express/WebSocket dependencies, and npm `overrides` for `tar` and `minimatch`).

To verify dependency health at any time:
```bash
npm --prefix local-pos audit
npm --prefix cloud-server audit
```
