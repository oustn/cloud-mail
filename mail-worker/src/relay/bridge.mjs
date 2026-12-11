/* Shared relay protocol. The receiver must durably persist the message before acknowledging. */
const encoder = new TextEncoder();
const PATH = '/_mail-relay/v1';
export const MAX_BYTES = 2 * 1024 * 1024;
const HEX_64 = /^[a-f0-9]{64}$/u;
const KEY_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
// Pilot accepts ASCII SMTP envelopes only. The raw mail body remains byte-exact.
const LOCAL = /^[\x21-\x3f\x41-\x7e]{1,192}$/u;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (value) => Uint8Array.from(value.match(/../gu), (b) => Number.parseInt(b, 16));
const digest = async (value) => hex(await crypto.subtle.digest('SHA-256', value));
const envelope = (value, allowEmpty = false) => {
  if (allowEmpty && (value === '' || value === '<>')) return '';
  if (typeof value !== 'string' || value.length > 254) throw new Error('Invalid SMTP envelope');
  const i = value.lastIndexOf('@');
  if (!LOCAL.test(value.slice(0, i)) || !DOMAIN.test(value.slice(i + 1)) || i < 1) throw new Error('Invalid SMTP envelope');
  return value.slice(0, i) + '@' + value.slice(i + 1).toLowerCase();
};
class TooLarge extends Error {}
async function bounded(body, limit) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw new TooLarge('Message too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}
const canonical = ({ keyId, timestamp, from, to, hash, audience }) =>
  encoder.encode(JSON.stringify(['v1', 'POST', PATH, audience, keyId, timestamp, from, to, hash]));
const signingKey = async (secret, operation) => {
  if (!HEX_64.test(secret)) throw new Error('Expected 32 random bytes as hex');
  return crypto.subtle.importKey('raw', unhex(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [operation]);
};
const response = (status) => new Response(null, {status, headers: {'cache-control':'no-store'}});
export async function createRelayRequest(message, cfg, now = Date.now()) {
  const url = new URL(cfg.url);
  if (url.protocol !== 'https:' || url.pathname !== PATH || url.search || url.hash || url.username || url.password || !KEY_ID.test(cfg.keyId)) {
    throw new Error('Invalid relay destination');
  }
  if (message.rawSize > MAX_BYTES) throw new TooLarge('Message too large');
  const from = envelope(message.from, true), to = envelope(message.to);
  const body = await bounded(message.raw, MAX_BYTES);
  const hash = await digest(body), timestamp = Math.floor(now / 1000);
  const keyId = cfg.keyId;
  const sig = hex(await crypto.subtle.sign('HMAC', await signingKey(cfg.secret, 'sign'), canonical({keyId,timestamp,from,to,hash,audience:url.origin})));
  return new Request(url, { method:'POST', redirect:'manual', body, headers:{
    'content-type':'message/rfc822','x-relay-key':keyId,'x-relay-timestamp':String(timestamp),
    'x-envelope-from':from,'x-envelope-to':to,'x-mime-sha256':hash,'x-relay-signature':sig,
  }});
}
export async function relayEmail(message, cfg, send = fetch) {
  try {
    const result = await send(await createRelayRequest(message, cfg));
    if (result.status === 204) return;
    if (result.status === 413) { message.setReject('Message exceeds relay size limit'); return; }
    if (result.status === 422) { message.setReject('Recipient rejected by mailbox policy'); return; }
    // Transient failures must propagate to Cloudflare's SMTP handler; do not acknowledge them.
    console.warn({ event: 'relay_upstream_not_accepted', status: result.status });
    throw new Error('Mail relay did not accept delivery');
  } catch (error) {
    if (error instanceof TooLarge) { message.setReject('Message exceeds relay size limit'); return; }
    throw error;
  }
}
export async function ingest(request, { keys, accept, origin, now = Date.now() }) {
  const u = new URL(request.url);
  if (u.pathname !== PATH || u.origin !== origin || u.search) return response(404);
  if (request.method !== 'POST') return response(405);
  if (request.headers.get('content-type') !== 'message/rfc822') return response(415);
  const h = (name) => request.headers.get(name);
  const keyId = h('x-relay-key'), stamp = h('x-relay-timestamp'), hash = h('x-mime-sha256'), sig = h('x-relay-signature');
  if (!KEY_ID.test(keyId ?? '') || !/^\d{10}$/u.test(stamp ?? '') || !HEX_64.test(hash ?? '') || !HEX_64.test(sig ?? '')) return response(401);
  const timestamp = Number(stamp);
  if (Math.abs(Math.floor(now / 1000) - timestamp) > 300) return response(401);
  const key = Object.hasOwn(keys, keyId) ? keys[keyId] : undefined;
  if (!key) return response(401);
  let from, to;
  try { from = envelope(h('x-envelope-from'), true); to = envelope(h('x-envelope-to')); } catch { return response(400); }
  const signed = canonical({keyId,timestamp,from,to,hash,audience:u.origin});
  if (!await crypto.subtle.verify('HMAC', await signingKey(key.secret, 'verify'), unhex(sig), signed)) return response(401);
  if (!key.domains.includes(to.slice(to.lastIndexOf('@') + 1))) return response(403);
  let body;
  try { body = await bounded(request.body, MAX_BYTES); } catch (error) { if (error instanceof TooLarge) return response(413); throw error; }
  if (await digest(body) !== hash) return response(401);
  const deliveryId = await digest(encoder.encode(JSON.stringify(['v1', key.issuer, from, to, hash])));
  // accept() must persist durably and atomically deduplicate this ID before returning.
  const result = await accept({deliveryId,from,to,body,issuer:key.issuer});
  if (result === 'accepted' || result === 'duplicate') return response(204);
  if (result === 'rejected') return response(422);
  return response(503);
}
