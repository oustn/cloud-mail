// Preserve Cloud Mail's existing mailbox authorization and classification before calling this writer.
const mapping = Object.freeze({
  to_email:'toEmail', to_name:'toName', send_email:'sendEmail', name:'name',
  sender_email:'senderEmail', subject:'subject', code:'code', content:'content', text:'text',
  cc:'cc', bcc:'bcc', recipient:'recipient', in_reply_to:'inReplyTo', relation:'relation',
  message_id:'messageId', user_id:'userId', account_id:'accountId',
});
const nullable = new Set(['send_email','name','subject','content','text','recipient']);
export async function putMailboxMessage({ db, putAttachment, deliveryId, params, attachments = [], allowUnassigned = false }) {
  const assigned = params.userId > 0 && params.accountId > 0 && params.status === 0;
  const unassigned = allowUnassigned && params.userId === 0 && params.accountId === 0 && params.status === 7;
  if (!/^[0-9a-f]{64}$/u.test(deliveryId) || !(assigned || unassigned))
    throw new TypeError('Invalid relay mailbox classification');
  // A completed receipt can short circuit before doing attachment writes.
  const existing = await db.prepare('SELECT email_id FROM email WHERE relay_delivery_id=?').bind(deliveryId).first();
  if (existing) return { status:'duplicate', emailId:existing.email_id };
  // Store attachment bytes first with stable keys. A failed retry may leave a blob, never a visible partial message.
  const attRows = [];
  for (const a of attachments) {
    await putAttachment(a);
    attRows.push({
      key:a.key,filename:a.filename??null,mime:a.mimeType??null,size:a.size??null,
      type:a.type??0,disposition:a.disposition??null,related:a.related??null,
      contentId:a.contentId??null,encoding:a.encoding??null,
    });
  }
  const fields=Object.keys(mapping);
  const values=fields.map((column)=>{
    const v=params[mapping[column]];
    return v ?? (nullable.has(column)?null:['cc','bcc'].includes(column)?'[]':'');
  });
  // Both SQL statements run on one D1 transaction. changes() is 1 only if the first statement inserted.
  const insert=db.prepare(`INSERT INTO email
    (${fields.join(',')},relay_delivery_id,type,status,is_del,unread)
    VALUES (${fields.map(()=>'?').join(',')},?,0,?,0,0)
    ON CONFLICT(relay_delivery_id) DO NOTHING`).bind(...values,deliveryId,params.status);
  const insertAtt=db.prepare(`INSERT INTO attachments
    (email_id,user_id,account_id,key,filename,mime_type,size,type,disposition,related,content_id,encoding)
    SELECT e.email_id,e.user_id,e.account_id,
      json_extract(a.value,'$.key'),json_extract(a.value,'$.filename'),
      json_extract(a.value,'$.mime'),json_extract(a.value,'$.size'),
      json_extract(a.value,'$.type'),json_extract(a.value,'$.disposition'),
      json_extract(a.value,'$.related'),json_extract(a.value,'$.contentId'),
      json_extract(a.value,'$.encoding')
    FROM json_each(?) a JOIN email e ON e.relay_delivery_id=?
    WHERE changes()=1`).bind(JSON.stringify(attRows),deliveryId);
  const read=db.prepare('SELECT email_id FROM email WHERE relay_delivery_id=?').bind(deliveryId);
  const result=await db.batch([insert,insertAtt,read]);
  if(!result.every(x=>x.success)||!result[2].results?.[0]?.email_id)throw new Error('Mail transaction not confirmed');
  return { status:result[0].meta.changes===1?'stored':'duplicate', emailId:result[2].results[0].email_id };
}
