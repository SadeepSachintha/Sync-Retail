import crypto from 'crypto';

/**
 * Build per-terminal Bearer + HMAC-SHA256 + timestamp/nonce headers for Cloud Sync API requests.
 */
export function buildSyncAuthHeaders({
  method,
  url,
  bodyString = '',
  registerId,
  storeId,
  tenantId,
  apiKey,
  hmacSecret,
  timestamp = String(Date.now()),
  nonce = crypto.randomBytes(16).toString('hex')
}) {
  const parsedUrl = new URL(url);
  const pathWithQuery = parsedUrl.pathname + parsedUrl.search;
  const bodyHash = crypto
    .createHash('sha256')
    .update(Buffer.from(bodyString || '', 'utf8'))
    .digest('hex');

  const canonical = `${method.toUpperCase()}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${bodyHash}`;
  const signature = crypto
    .createHmac('sha256', hmacSecret)
    .update(canonical, 'utf8')
    .digest('hex');

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'X-Register-Id': registerId,
    'X-Store-Id': storeId,
    'X-Tenant-Id': tenantId,
    'X-Sync-Timestamp': timestamp,
    'X-Sync-Nonce': nonce,
    'X-Sync-Signature': signature
  };

  if (bodyString) {
    headers['Content-Type'] = 'application/json';
  }

  return headers;
}
