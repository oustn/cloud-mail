// Staging adapter. Do not attach to production until the end-to-end mailbox insert is idempotent.
const ID = /^[0-9a-f]{64}$/u;
const putIfMissing = new Headers({'if-none-match':'*'});
const stored = (result) => { if (!result.success) throw new Error('D1 write failed'); return result.meta.changes; };
export function makeSpool({ db, bucket, clock = Date.now, keyPrefix = 'relay/v1/' }) {
  const now = () => Math.floor(clock()/1000);
  return {
    async accept({ deliveryId, issuer, from, to, body }) {
      if (!ID.test(deliveryId)) throw new TypeError('Invalid delivery ID');
      const key = keyPrefix + deliveryId + '.eml';
      // First make the bytes durable. Conditional put is safe for concurrent retries.
      const result = await bucket.put(key, body, {onlyIf:putIfMissing,httpMetadata:{contentType:'message/rfc822'}});
      if (result === null && !await bucket.head(key)) throw new Error('Message object not found');
      const t = now();
      const changes = stored(await db.prepare(`
        INSERT INTO relay_incoming (delivery_id,issuer,envelope_from,envelope_to,object_key,received_at,available_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(delivery_id) DO NOTHING
      `).bind(deliveryId,issuer,from,to,key,t,t).run());
      return changes === 1 ? 'accepted' : 'duplicate';
    },
    async take() {
      const t = now();
      const token = crypto.randomUUID();
      // The selection and claim are one atomic SQL statement.
      return db.prepare(`
        UPDATE relay_incoming
        SET status='leased', lease_until=?, lease_token=?, attempts=attempts+1
        WHERE delivery_id = (
          SELECT delivery_id FROM relay_incoming
          WHERE (status='queued' AND available_at<=?)
             OR (status='leased' AND lease_until<=?)
          ORDER BY received_at, delivery_id LIMIT 1
        )
        RETURNING *
      `).bind(t+120,token,t,t).first();
    },
    async processOne(storeInMailbox) {
      const row = await this.take();
      if (!row) return 'empty';
      let state='done', available=now();
      try {
        const object = await bucket.get(row.object_key);
        if (!object) throw new Error('Message object not found');
        // Callback must use deliveryId as a unique key for the final mail row.
        const outcome=await storeInMailbox({
          deliveryId:row.delivery_id,from:row.envelope_from,to:row.envelope_to,
          issuer:row.issuer,raw:object.body,
        });
        if (outcome==='rejected') state='dead';
        else if(outcome!=='stored' && outcome!=='duplicate') throw new Error('Mailbox write not confirmed');
      } catch {
        state=row.attempts>=8?'dead':'queued';
        available=now()+Math.min(3600,5*2**row.attempts);
      }
      const changed=stored(await db.prepare(`
        UPDATE relay_incoming SET status=?,available_at=?,lease_until=NULL,lease_token=NULL
        WHERE delivery_id=? AND status='leased' AND lease_token=?
      `).bind(state,available,row.delivery_id,row.lease_token).run());
      return changed===1?state:'lease_lost';
    },
  };
}
