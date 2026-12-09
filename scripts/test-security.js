/**
 * Sync Retail POS - Comprehensive Security Audit & Verification Test Suite
 * Tests local cryptography (AES-256-GCM + AAD), Argon2id PIN hashing, tamper-evident audit logs,
 * Neon PostgreSQL TLS enforcement, Cloud Sync Bearer/HMAC/replay protection, tenant isolation,
 * and client bundle secret exposure.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');

const LOCAL_POS_URL = 'http://localhost:3000';
const CLOUD_SERVER_URL = 'http://localhost:4000';
const DEV_CREDS_PATH = path.join(__dirname, '..', '.dev-sync-credentials.json');
const CLOUD_SQLITE_PATH = path.join(__dirname, '..', 'cloud-server', 'data', 'cloud_central.sqlite');

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const BLUE = '\x1b[34m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

function log(msg, color = RESET) {
  console.log(`${color}${msg}${RESET}`);
}

function assert(condition, message) {
  if (condition) {
    log(`[PASS] ${message}`, GREEN);
  } else {
    log(`[FAIL] ${message}`, RED);
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertThrows(fn, message) {
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
  }
  assert(threw, message);
}

async function assertRejects(asyncFn, message) {
  let threw = false;
  try {
    await asyncFn();
  } catch (err) {
    threw = true;
  }
  assert(threw, message);
}

function walkFiles(dir) {
  let results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

async function runTests() {
  log('==========================================================', BLUE);
  log('   SYNC RETAIL SECURITY AUDIT & HARDENING TEST SUITE      ', BLUE);
  log('==========================================================', BLUE);

  const creds = JSON.parse(fs.readFileSync(DEV_CREDS_PATH, 'utf8'));
  const cryptoMod = await import('../local-pos/crypto.js');
  const authMod = await import('../local-pos/auth.js');
  const auditMod = await import('../local-pos/auditLog.js');
  const dbMod = await import('../local-pos/db.js');
  const signerMod = await import('../local-pos/syncSigner.js');
  const cloudDbMod = await import('../cloud-server/db.js');

  // ------------------------------------------------------------------
  // 1. Local Cryptographic Storage & Key Management
  // ------------------------------------------------------------------
  log('\n[1] Testing AES-256-GCM + AAD + HKDF Key Management...', BLUE);

  const c1 = cryptoMod.encrypt('100.50', 'sales:1:total_amount');
  const c2 = cryptoMod.encrypt('100.50', 'sales:1:total_amount');
  assert(c1 !== c2, 'Unique random IV generated per encryption operation.');
  assert(c1.startsWith('v2:') && c1.split(':').length === 4, 'Ciphertext uses authenticated v2:iv:tag:ct envelope.');
  assert(cryptoMod.decrypt(c1, 'sales:1:total_amount') === 100.5, 'Decrypt returns exact numeric value with matching AAD.');

  // Tamper ciphertext
  const parts = c1.split(':');
  const tamperedCt = parts[3].slice(0, -2) + (parts[3].endsWith('00') ? 'ff' : '00');
  assertThrows(
    () => cryptoMod.decrypt(`${parts[0]}:${parts[1]}:${parts[2]}:${tamperedCt}`, 'sales:1:total_amount'),
    'Tampered ciphertext throws IntegrityError (fail-closed).'
  );

  // Tamper auth tag
  const tamperedTag = parts[2].slice(0, -2) + (parts[2].endsWith('00') ? 'ff' : '00');
  assertThrows(
    () => cryptoMod.decrypt(`${parts[0]}:${parts[1]}:${tamperedTag}:${parts[3]}`, 'sales:1:total_amount'),
    'Tampered GCM auth tag throws IntegrityError.'
  );

  // Cross-column AAD mismatch
  assertThrows(
    () => cryptoMod.decrypt(c1, 'sales:2:total_amount'),
    'Cross-row/cross-column AAD mismatch throws IntegrityError.'
  );

  // Plaintext injection rejected
  assertThrows(
    () => cryptoMod.decrypt('999.99', 'sales:1:total_amount'),
    'Unencrypted plaintext injection in encrypted column throws IntegrityError.'
  );

  // Fail-closed key resolution in production
  assertThrows(
    () => cryptoMod.resolveMasterKey({ env: { NODE_ENV: 'production' }, salt: crypto.randomBytes(32) }),
    'Production startup fails closed when LOCAL_DB_KEY is missing.'
  );
  assertThrows(
    () =>
      cryptoMod.resolveMasterKey({
        env: { NODE_ENV: 'production', LOCAL_DB_KEY: 'sync_retail_secret_pos_key_2026' },
        salt: crypto.randomBytes(32)
      }),
    'Production startup rejects weak hardcoded key sync_retail_secret_pos_key_2026.'
  );

  // ------------------------------------------------------------------
  // 2. Argon2id PIN Hashing, POS Operator Auth & Lockout
  // ------------------------------------------------------------------
  log('\n[2] Testing Argon2id PIN Hashing & Operator Auth...', BLUE);

  const hashA = authMod.hashSecret('847291');
  const hashB = authMod.hashSecret('847291');
  assert(hashA.startsWith('$argon2id$'), 'Operator PINs are hashed with Argon2id PHC format.');
  assert(hashA !== hashB, 'Argon2id hashes use unique random salts.');
  assert(authMod.verifySecret('847291', hashA) === true, 'verifySecret accepts valid PIN.');
  assert(authMod.verifySecret('000000', hashA) === false, 'verifySecret rejects invalid PIN.');
  assert(authMod.verifySecret('hello', '5d41402abc4b2a76b9719d911017c592') === false, 'verifySecret rejects MD5.');
  assert(authMod.verifySecret('hello', 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d') === false, 'verifySecret rejects SHA-1.');
  assert(authMod.verifySecret('hello', 'hello') === false, 'verifySecret rejects plaintext.');

  const unauthSalesRes = await fetch(`${LOCAL_POS_URL}/api/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [], paymentMethod: 'Cash', totalAmount: 0 })
  });
  assert(unauthSalesRes.status === 401, 'Unauthenticated POST /api/sales returns 401.');

  const unauthShiftRes = await fetch(`${LOCAL_POS_URL}/api/shifts/open`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ opening_float: 1000 })
  });
  assert(unauthShiftRes.status === 401, 'Unauthenticated POST /api/shifts/open returns 401.');

  const loginRes = await fetch(`${LOCAL_POS_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'manager', pin: creds.posManagerPin })
  });
  assert(loginRes.ok, 'Manager operator login with Argon2id PIN succeeds.');
  const loginData = await loginRes.json();
  const managerToken = loginData.token;

  // Create dedicated lockout probe operator and trigger 5-attempt lockout
  const probeUser = `probe_${Date.now()}`;
  const createProbeRes = await fetch(`${LOCAL_POS_URL}/api/auth/operators`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${managerToken}`
    },
    body: JSON.stringify({ username: probeUser, pin: '991122', role: 'cashier' })
  });
  assert(createProbeRes.status === 201, 'Manager created temporary lockout probe operator.');

  let lockoutStatus = 0;
  for (let i = 0; i < 5; i++) {
    const attemptRes = await fetch(`${LOCAL_POS_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: probeUser, pin: '000000' })
    });
    lockoutStatus = attemptRes.status;
  }
  assert(lockoutStatus === 429, 'Operator account locks out with 429 after 5 failed PIN attempts.');

  // ------------------------------------------------------------------
  // 3. Tamper-Evident Offline Audit Logs
  // ------------------------------------------------------------------
  log('\n[3] Testing Tamper-Evident Offline Audit Logs...', BLUE);

  const auditVerifyRes = await fetch(`${LOCAL_POS_URL}/api/audit/verify`, {
    headers: { Authorization: `Bearer ${managerToken}` }
  });
  assert(auditVerifyRes.ok, 'GET /api/audit/verify authenticated endpoint succeeded.');
  const auditVerifyData = await auditVerifyRes.json();
  assert(auditVerifyData.valid === true && auditVerifyData.count >= 1, `Live audit chain valid (${auditVerifyData.count} entries).`);

  // Isolated in-memory SQLite trigger & chain tamper test
  const memDb = await open({ filename: ':memory:', driver: sqlite3.Database });
  await dbMod.initializeLocalSchema(memDb);
  await auditMod.appendAuditLog(memDb, {
    registerId: 'REG-TEST',
    storeId: 'store-01',
    actor: 'cashier',
    action: 'SALE_CREATED',
    details: { amount: 100 }
  });
  await auditMod.appendAuditLog(memDb, {
    registerId: 'REG-TEST',
    storeId: 'store-01',
    actor: 'cashier',
    action: 'SHIFT_CLOSE',
    details: { discrepancy: 0 }
  });
  const memValid = await auditMod.verifyAuditLogChain(memDb);
  assert(memValid.valid === true && memValid.count === 2, 'In-memory audit log chain verified intact.');

  await assertRejects(
    () => memDb.run("UPDATE audit_logs SET details = '{\"amount\":1}' WHERE seq = 1"),
    'SQLite BEFORE UPDATE trigger blocks silent modification of audit_logs.'
  );
  await assertRejects(
    () => memDb.run('DELETE FROM audit_logs WHERE seq = 1'),
    'SQLite BEFORE DELETE trigger blocks silent deletion of audit_logs.'
  );

  // Bypass trigger as simulated raw disk tampering and ensure cryptographic chain detects it
  await memDb.exec('DROP TRIGGER audit_logs_no_update;');
  await memDb.run("UPDATE audit_logs SET details = '{\"amount\":1}' WHERE seq = 1");
  const memTampered = await auditMod.verifyAuditLogChain(memDb);
  assert(
    memTampered.valid === false && memTampered.tamperedAtSeq === 1,
    `Cryptographic hash/HMAC chain detected raw DB tampering at seq=${memTampered.tamperedAtSeq}.`
  );
  await memDb.close();

  // ------------------------------------------------------------------
  // 4. Neon PostgreSQL TLS Enforcement
  // ------------------------------------------------------------------
  log('\n[4] Testing Neon PostgreSQL TLS (sslmode=require) Enforcement...', BLUE);

  assertThrows(
    () =>
      cloudDbMod.validatePostgresTlsConfig({
        NEON_DATABASE_URL: 'postgresql://user:pass@ep-cool-host.us-east-2.aws.neon.tech/neondb'
      }),
    'Neon URL without sslmode=require is rejected.'
  );
  assertThrows(
    () =>
      cloudDbMod.validatePostgresTlsConfig({
        NEON_DATABASE_URL: 'postgresql://user:pass@ep-cool-host.us-east-2.aws.neon.tech/neondb?sslmode=disable'
      }),
    'Neon URL with sslmode=disable is rejected.'
  );
  const validNeonCfg = cloudDbMod.validatePostgresTlsConfig({
    NEON_DATABASE_URL: 'postgresql://user:pass@ep-cool-host.us-east-2.aws.neon.tech/neondb?sslmode=require'
  });
  assert(
    validNeonCfg && validNeonCfg.ssl && validNeonCfg.ssl.rejectUnauthorized === true,
    'Neon URL with sslmode=require enforces strict TLS certificate validation.'
  );

  // ------------------------------------------------------------------
  // 5. Cloud Sync Auth, HMAC, Replay Protection & Tenant Isolation
  // ------------------------------------------------------------------
  log('\n[5] Testing Cloud Sync Auth, Replay Protection & Tenant Isolation...', BLUE);

  const unauthCloudEndpoints = [
    { url: `${CLOUD_SERVER_URL}/api/sync/catalog`, method: 'GET' },
    { url: `${CLOUD_SERVER_URL}/api/sync/sales`, method: 'POST', body: JSON.stringify({ sales: [] }) },
    { url: `${CLOUD_SERVER_URL}/api/admin/sales`, method: 'GET' },
    { url: `${CLOUD_SERVER_URL}/api/admin/products`, method: 'POST', body: JSON.stringify({}) }
  ];
  for (const ep of unauthCloudEndpoints) {
    const r = await fetch(ep.url, {
      method: ep.method,
      headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
      body: ep.body
    });
    assert(r.status === 401, `Unauthenticated ${ep.method} ${new URL(ep.url).pathname} returns 401.`);
  }

  // Bad signature
  const catalogUrl = `${CLOUD_SERVER_URL}/api/sync/catalog`;
  const badSigHeaders = signerMod.buildSyncAuthHeaders({
    method: 'GET',
    url: catalogUrl,
    registerId: creds.registerId,
    storeId: creds.storeId,
    tenantId: creds.tenantId,
    apiKey: creds.registerApiKey,
    hmacSecret: 'wrong_hmac_secret_value_000000000000000000000000000000000000'
  });
  const badSigRes = await fetch(catalogUrl, { headers: badSigHeaders });
  assert(badSigRes.status === 401, 'Tampered HMAC signature rejected with 401.');

  // Expired timestamp (> 5 minutes old)
  const expiredTs = String(Date.now() - 10 * 60 * 1000);
  const expiredHeaders = signerMod.buildSyncAuthHeaders({
    method: 'GET',
    url: catalogUrl,
    registerId: creds.registerId,
    storeId: creds.storeId,
    tenantId: creds.tenantId,
    apiKey: creds.registerApiKey,
    hmacSecret: creds.syncHmacSecret,
    timestamp: expiredTs
  });
  const expiredRes = await fetch(catalogUrl, { headers: expiredHeaders });
  assert(expiredRes.status === 401, 'Expired sync timestamp rejected with 401.');

  // Replay attack (identical signed request sent twice)
  const replayHeaders = signerMod.buildSyncAuthHeaders({
    method: 'GET',
    url: catalogUrl,
    registerId: creds.registerId,
    storeId: creds.storeId,
    tenantId: creds.tenantId,
    apiKey: creds.registerApiKey,
    hmacSecret: creds.syncHmacSecret
  });
  const replayFirst = await fetch(catalogUrl, { headers: replayHeaders });
  const replaySecond = await fetch(catalogUrl, { headers: replayHeaders });
  assert(replayFirst.ok, 'Fresh signed sync request accepted (200).');
  assert(replaySecond.status === 401, 'Replayed sync request (duplicate nonce) rejected with 401.');

  // Cross-tenant / cross-store isolation test
  const cloudDb = await open({ filename: CLOUD_SQLITE_PATH, driver: sqlite3.Database });
  const otherTerminal = {
    registerId: 'REG-STORE-B',
    tenantId: 'tenant-other',
    storeId: 'store-02',
    apiKey: crypto.randomBytes(32).toString('hex'),
    hmacSecret: crypto.randomBytes(32).toString('hex')
  };
  const otherTokenHash = crypto.createHash('sha256').update(otherTerminal.apiKey).digest('hex');

  try {
    await cloudDb.run(
      `INSERT OR REPLACE INTO terminals (register_id, tenant_id, store_id, token_hash, hmac_secret, active, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
      [
        otherTerminal.registerId,
        otherTerminal.tenantId,
        otherTerminal.storeId,
        otherTokenHash,
        otherTerminal.hmacSecret,
        new Date().toISOString()
      ]
    );

    // Record store-01 product 1 stock before attack
    const adminCatBeforeRes = await fetch(`${CLOUD_SERVER_URL}/api/admin/catalog`, {
      headers: { Authorization: `Bearer ${creds.adminApiKey}` }
    });
    const adminCatBefore = await adminCatBeforeRes.json();
    const prod1Before = adminCatBefore.find((p) => p.id === 1);
    assert(prod1Before !== undefined, 'Found store-01 product ID 1 before cross-tenant test.');

    // 5a. Spoofing registerId in body
    const syncSalesUrl = `${CLOUD_SERVER_URL}/api/sync/sales`;
    const spoofBody = JSON.stringify({
      registerId: 'REG-01',
      sales: []
    });
    const spoofHeaders = signerMod.buildSyncAuthHeaders({
      method: 'POST',
      url: syncSalesUrl,
      bodyString: spoofBody,
      registerId: otherTerminal.registerId,
      storeId: otherTerminal.storeId,
      tenantId: otherTerminal.tenantId,
      apiKey: otherTerminal.apiKey,
      hmacSecret: otherTerminal.hmacSecret
    });
    const spoofRes = await fetch(syncSalesUrl, { method: 'POST', headers: spoofHeaders, body: spoofBody });
    assert(spoofRes.status === 403, 'Register ID spoofing in sync body rejected with 403.');

    // 5b. Attempting to decrement store-01 product stock from tenant-other / store-02
    const crossTenantBody = JSON.stringify({
      registerId: otherTerminal.registerId,
      storeId: otherTerminal.storeId,
      tenantId: otherTerminal.tenantId,
      sales: [
        {
          id: crypto.randomUUID(),
          total_amount: 15.99,
          payment_method: 'Cash',
          created_at: new Date().toISOString(),
          items: [{ productId: 1, quantity: 5, unitPrice: 15.99 }]
        }
      ]
    });
    const crossTenantHeaders = signerMod.buildSyncAuthHeaders({
      method: 'POST',
      url: syncSalesUrl,
      bodyString: crossTenantBody,
      registerId: otherTerminal.registerId,
      storeId: otherTerminal.storeId,
      tenantId: otherTerminal.tenantId,
      apiKey: otherTerminal.apiKey,
      hmacSecret: otherTerminal.hmacSecret
    });
    const crossTenantRes = await fetch(syncSalesUrl, {
      method: 'POST',
      headers: crossTenantHeaders,
      body: crossTenantBody
    });
    assert(crossTenantRes.status === 403, 'Cross-tenant/store inventory decrement rejected with 403.');

    const adminCatAfterRes = await fetch(`${CLOUD_SERVER_URL}/api/admin/catalog`, {
      headers: { Authorization: `Bearer ${creds.adminApiKey}` }
    });
    const adminCatAfter = await adminCatAfterRes.json();
    const prod1After = adminCatAfter.find((p) => p.id === 1);
    assert(
      prod1After.stock_quantity === prod1Before.stock_quantity,
      'Store-01 inventory quantity remained intact after cross-tenant sync attempt.'
    );

    // 5c. Catalog scoping
    const otherCatHeaders = signerMod.buildSyncAuthHeaders({
      method: 'GET',
      url: catalogUrl,
      registerId: otherTerminal.registerId,
      storeId: otherTerminal.storeId,
      tenantId: otherTerminal.tenantId,
      apiKey: otherTerminal.apiKey,
      hmacSecret: otherTerminal.hmacSecret
    });
    const otherCatRes = await fetch(catalogUrl, { headers: otherCatHeaders });
    const otherCat = await otherCatRes.json();
    assert(
      otherCatRes.ok && Array.isArray(otherCat) && otherCat.length === 0,
      'Other tenant/store catalog query returns 0 products from store-01.'
    );
  } finally {
    await cloudDb.run('DELETE FROM sync_nonces WHERE register_id = ?', [otherTerminal.registerId]);
    await cloudDb.run('DELETE FROM terminals WHERE register_id = ?', [otherTerminal.registerId]);
    await cloudDb.close();
  }

  // ------------------------------------------------------------------
  // 6. Client Bundle Secret Exposure Scan
  // ------------------------------------------------------------------
  log('\n[6] Scanning Client Bundles for Exposed Secrets...', BLUE);

  const clientDirs = [
    path.join(__dirname, '..', 'local-pos', 'public'),
    path.join(__dirname, '..', 'cloud-server', 'public')
  ];
  const forbiddenPatterns = [
    'NEON_DATABASE_URL',
    'DATABASE_URL',
    'LOCAL_DB_KEY',
    'REGISTER_API_KEY',
    'SYNC_HMAC_SECRET',
    'ADMIN_API_KEY',
    'DB_PASSWORD',
    'sync_retail_secret_pos_key_2026',
    'postgres_pass'
  ];

  const scannedFiles = clientDirs.flatMap(walkFiles);
  let leaked = [];
  for (const file of scannedFiles) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of forbiddenPatterns) {
      if (content.includes(pat)) {
        leaked.push(`${path.basename(file)} contains ${pat}`);
      }
    }
  }
  assert(leaked.length === 0, `Scanned ${scannedFiles.length} client bundle files; zero secrets or DB URLs found.`);

  log('\n==========================================================', GREEN);
  log('   ALL SECURITY AUDIT & HARDENING TESTS PASSED!           ', GREEN);
  log('==========================================================', GREEN);
}

runTests().catch((err) => {
  log(`\n[ERROR] Security test suite failed: ${err.message}`, RED);
  process.exit(1);
});
