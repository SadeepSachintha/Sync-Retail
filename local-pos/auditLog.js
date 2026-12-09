import crypto from 'crypto';
import { computeAuditHmac, verifyAuditHmac } from './crypto.js';

const dbWriteQueues = new WeakMap();

function serializeForDb(db, fn) {
  const prev = dbWriteQueues.get(db) || Promise.resolve();
  const next = prev.then(fn, fn);
  dbWriteQueues.set(db, next.catch(() => {}));
  return next;
}

function computeEntryDigest({ seq, timestamp, registerId, storeId, actor, action, details, prevHash }) {
  const canonical = JSON.stringify([
    seq,
    timestamp,
    registerId,
    storeId,
    actor,
    action,
    details,
    prevHash
  ]);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Append a hash-chained and HMAC-authenticated entry to the local offline audit log.
 */
export function appendAuditLog(db, { registerId, storeId, actor, action, details }) {
  return serializeForDb(db, async () => {
    const last = await db.get('SELECT seq, entry_hash FROM audit_logs ORDER BY seq DESC LIMIT 1');
    const seq = last ? last.seq + 1 : 1;
    const prevHash = last ? last.entry_hash : '0'.repeat(64);
    const timestamp = new Date().toISOString();
    const detailsStr = typeof details === 'string' ? details : JSON.stringify(details ?? {});

    const entryHash = computeEntryDigest({
      seq,
      timestamp,
      registerId: String(registerId),
      storeId: String(storeId),
      actor: String(actor),
      action: String(action),
      details: detailsStr,
      prevHash
    });
    const entryHmac = computeAuditHmac(entryHash);

    await db.run(
      `INSERT INTO audit_logs
       (seq, timestamp, register_id, store_id, actor, action, details, prev_hash, entry_hash, entry_hmac)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [seq, timestamp, registerId, storeId, actor, action, detailsStr, prevHash, entryHash, entryHmac]
    );

    return { seq, timestamp, entryHash, entryHmac };
  });
}

/**
 * Walk every row in audit_logs and verify sequence continuity, hash linkage, and keyed HMAC.
 */
export async function verifyAuditLogChain(db) {
  const rows = await db.all('SELECT * FROM audit_logs ORDER BY seq ASC');
  let expectedSeq = 1;
  let expectedPrevHash = '0'.repeat(64);

  for (const row of rows) {
    if (row.seq !== expectedSeq) {
      return {
        valid: false,
        count: rows.length,
        tamperedAtSeq: row.seq,
        reason: `Sequence gap or out-of-order entry (expected ${expectedSeq}, got ${row.seq})`
      };
    }

    if (row.prev_hash !== expectedPrevHash) {
      return {
        valid: false,
        count: rows.length,
        tamperedAtSeq: row.seq,
        reason: 'Hash chain linkage mismatch (prev_hash)'
      };
    }

    const recomputedHash = computeEntryDigest({
      seq: row.seq,
      timestamp: row.timestamp,
      registerId: row.register_id,
      storeId: row.store_id,
      actor: row.actor,
      action: row.action,
      details: row.details,
      prevHash: row.prev_hash
    });

    const hashMatches =
      typeof row.entry_hash === 'string' &&
      /^[a-fA-F0-9]{64}$/.test(row.entry_hash) &&
      crypto.timingSafeEqual(Buffer.from(recomputedHash, 'hex'), Buffer.from(row.entry_hash, 'hex'));

    if (!hashMatches) {
      return {
        valid: false,
        count: rows.length,
        tamperedAtSeq: row.seq,
        reason: 'Entry SHA-256 digest mismatch (record content modified)'
      };
    }

    if (!verifyAuditHmac(row.entry_hash, row.entry_hmac)) {
      return {
        valid: false,
        count: rows.length,
        tamperedAtSeq: row.seq,
        reason: 'Entry HMAC authentication failed'
      };
    }

    expectedSeq += 1;
    expectedPrevHash = row.entry_hash;
  }

  return {
    valid: true,
    count: rows.length,
    tamperedAtSeq: null,
    reason: null
  };
}
