import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../../workers/cloud-mail-relay-linkeng/index.mjs';
import { ingest } from '../../mail-worker/src/relay/bridge.mjs';

const recipient = 'bridge-test@source.example.net';
const origin = 'https://mail.example.com';
const secret = 'a1'.repeat(32);
const env = { RELAY_PILOT_MAILBOX: recipient, RELAY_PILOT_ORIGIN: origin, RELAY_PILOT_SECRET: secret };
const raw = 'Subject: fixture\r\nTo: decoy@example.net\r\n\r\nhello';
function fixture(to = recipient) {
  return { from: 'sender@example.net', to, rawSize: raw.length, raw: new Blob([raw]).stream(),
    setReject(reason) { this.rejected = reason; } };
}

test('configured source sends signed raw mail and SMTP envelope without following redirects', async (t) => {
  const message = fixture();
  const send = t.mock.method(globalThis, 'fetch', async (request) => {
    assert.equal(request.url, origin + '/_mail-relay/v1');
    assert.equal(request.redirect, 'manual');
    return ingest(request, {
      origin, keys: { 'linkeng-pilot': { issuer: 'fixture', secret, domains: ['source.example.net'] } },
      accept: async (payload) => {
        assert.equal(payload.to, recipient);
        assert.equal(new TextDecoder().decode(payload.body), raw);
        return 'accepted';
      },
    });
  });
  await worker.email(message, env);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(message.rejected, undefined);
});

test('source rejects mail outside the one configured address', async (t) => {
  const send = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  const message = fixture('other@source.example.net');
  await worker.email(message, env);
  assert.match(message.rejected, /Not a pilot mailbox/);
  assert.equal(send.mock.callCount(), 0);
});

test('missing config or HTTP redirect is a temporary failure, not an acknowledgment', async (t) => {
  await assert.rejects(worker.email(fixture(), {}), /not configured/);
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 302, headers: { location: 'https://other.example.net' },
  }));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const message = fixture();
  await assert.rejects(worker.email(message, env), /did not accept/);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(message.rejected, undefined);
});

test('catch-all uses exact zones, not subdomains or suffix lookalikes', async (t) => {
  const catchEnv = { ...env, RELAY_ALLOWED_DOMAINS: ['source.example.net', 'other.example.net'] };
  const send = t.mock.method(globalThis, 'fetch', async request => {
    assert.equal(request.headers.get('x-envelope-to'), 'new+tag@other.example.net');
    return new Response(null, { status: 204 });
  });
  await worker.email(fixture('new+tag@other.example.net'), catchEnv);
  for (const address of ['new@sub.other.example.net', 'new@lookalikeother.example.net', 'new@excluded.example.net']) {
    const denied = fixture(address);
    await worker.email(denied, catchEnv);
    assert.match(denied.rejected, /Not a pilot mailbox/);
  }
  assert.equal(send.mock.callCount(), 1);
  await assert.rejects(worker.email(fixture(), { ...env, RELAY_ALLOWED_DOMAINS: '*' }), /array/);
});
