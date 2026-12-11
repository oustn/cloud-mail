import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { createRelayRequest } from '../../mail-worker/src/relay/bridge.mjs';
const require=createRequire(new URL('../../mail-worker/package.json',import.meta.url));
const reqWrangler=createRequire(require.resolve('wrangler/package.json'));
const {Miniflare,convertV4MiniflareOptions}=reqWrangler('miniflare');
assert.ok(process.argv[2], 'Pass the absolute path to the Wrangler dry-run index.js bundle');
const path=await realpath(process.argv[2]);
const origin='https://mail.example.test';
const recipient='bridge-test@source.example.net';
const secret='ab'.repeat(32);
const mf=new Miniflare(convertV4MiniflareOptions({
  modules:true,scriptPath:path,compatibilityDate:'2025-06-04',
  d1Databases:{db:'cloud-mail-test-d1'},
  kvNamespaces:{kv:'cloud-mail-test-kv'},
  r2Buckets:{r2:'cloud-mail-test-attachments',relaySpool:'cloud-mail-private-relay-test'},
  durableObjects:{ws:{className:'MailHub',useSQLite:true}},
  bindings:{domain:['example.test','source.example.net'],admin:recipient,password:'fixture-only-pass',
    jwt_secret:'local-test-fixture-never-production',RELAY_PILOT_ENABLED:'true',RELAY_PILOT_SECRET:secret,RELAY_PILOT_ORIGIN:origin,RELAY_PILOT_MAILBOX:recipient,RELAY_ALLOWED_DOMAINS:['other.example.net']},
}));
try{
  const first=await mf.dispatchFetch(origin+'/api/setting/websiteConfig');
  const config=await first.json();assert.equal(config.code,200,JSON.stringify({code:config.code,message:config.message}));
  assert.ok(config.data.domainList.includes('@source.example.net'));
  const db=await mf.getD1Database('db');
  const sql=await readFile(new URL('../../mail-worker/migrations/0001-relay-pilot.sql',import.meta.url),'utf8');
  const statements=sql.replace(/^--[^\n]*$/gm,'').split(';').map(x=>x.trim()).filter(Boolean);
  await db.batch(statements.map(x=>db.prepare(x)));
  const mime=[
   'From: Synthetic Sender <sender@example.test>','To: decoy@example.test','Subject: Sealed bridge fixture',
   'Message-ID: <fixture-0001@example.test>','MIME-Version: 1.0','Content-Type: multipart/mixed; boundary=abc-123','',
   '--abc-123','Content-Type: text/plain; charset=utf-8','','fixture message',
   '--abc-123','Content-Type: application/octet-stream','Content-Disposition: attachment; filename="fixture.bin"',
   'Content-Transfer-Encoding: base64','','AP+A','--abc-123--','',
  ].join('\r\n');
  const message=to=>({from:'sender@example.test',to,rawSize:Buffer.byteLength(mime),raw:new Blob([mime]).stream()});
  const cfg={url:origin+'/_mail-relay/v1',keyId:'linkeng-pilot',secret};
  async function send(to) {
    const r=await createRelayRequest(message(to),cfg);
    return mf.dispatchFetch(r.url,{method:r.method,headers:r.headers,body:await r.arrayBuffer()});
  }
  const denied=await send('not-pilot@source.example.net');
  assert.equal((await send('unknown@excluded.example.net')).status,403);
  assert.equal((await send('unknown@sub.other.example.net')).status,403);
  assert.equal(denied.status,422);
  const [one,two]=await Promise.all([send(recipient),send(recipient)]);
  assert.deepEqual([one.status,two.status],[204,204]);
  let row;
  for (let i=0;i<60;i++){
    row=await db.prepare('SELECT delivery_id,status FROM relay_incoming').first();
    if(row?.status==='done') break;
    await wait(200);
  }
  assert.equal(row?.status,'done');
  const m=await db.prepare('SELECT count(*) AS n,min(to_email) AS recipient,min(email_id) AS id FROM email WHERE relay_delivery_id=?').bind(row.delivery_id).first();
  assert.equal(m.n,1);assert.equal(m.recipient,recipient);
  const a=await db.prepare('SELECT key,filename FROM attachments WHERE email_id=?').bind(m.id).first();
  assert.equal(a?.filename,'fixture.bin');
  const attachments=await mf.getR2Bucket('r2');
  const blob=await attachments.get(a.key);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),Uint8Array.of(0,255,128));
  const publicRaw=await mf.dispatchFetch(origin+'/oss/relay/v1/'+row.delivery_id+'.eml');
  assert.equal(publicRaw.status,404);
  const unknown='unknown+tag@other.example.net';
  assert.equal((await send(unknown)).status,204);
  assert.equal((await send(unknown)).status,204);
  let unassigned;
  for (let i=0;i<60;i++){
    unassigned=await db.prepare('SELECT count(*) AS n,min(user_id) AS uid,min(account_id) AS aid,min(status) AS status FROM email WHERE to_email=?').bind(unknown).first();
    if(unassigned?.n) break;
    await wait(200);
  }
  assert.deepEqual(unassigned,{n:1,uid:0,aid:0,status:7});
  console.log('WORKER_RELAY_OK: registered mailbox and unassigned catch-all; rejected outside zones; dedupe, attachment bytes, private spool');
} finally{await mf.dispose();}
