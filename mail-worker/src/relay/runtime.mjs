import { ingest } from './bridge.mjs';
import { recipientPolicy } from './recipients.mjs';
import { makeSpool } from './spool.mjs';
import { putMailboxMessage } from './mailbox.mjs';
import { email } from '../email/email';
import attService from '../service/att-service';

const keyId = 'linkeng-pilot';
export function relayReady(env) {
  return env.RELAY_PILOT_ENABLED === 'true' &&
    /^[a-f0-9]{64}$/u.test(env.RELAY_PILOT_SECRET ?? '') &&
    !!env.RELAY_PILOT_ORIGIN && recipientPolicy(env).domains.length > 0 && !!env.db && !!env.relaySpool;
}
function spool(env) { return makeSpool({db:env.db,bucket:env.relaySpool}); }
export async function drainRelay(env, ctx, max = 4) {
  if (!relayReady(env)) return;
  const policy = recipientPolicy(env);
  const storage = spool(env);
  for (let i=0;i<max;i++){
    const result=await storage.processOne(async (event)=>{
      if (!policy.allows(event.to)) return 'rejected';
      const allowUnassigned = policy.allowsUnassigned(event.to);
      let rejected = false;
      const m = {
        from:event.from,to:event.to,raw:event.raw,
        setReject(){rejected=true;},
      };
      const commit=async (params,attachments)=>putMailboxMessage({
        db:env.db,deliveryId:event.deliveryId,params,attachments,allowUnassigned,
        putAttachment:(attachment)=>attService.putReceivedBlob({env},attachment),
      });
      const out = await email(m,env,ctx,{commit,allowUnassigned});
      return rejected ? 'rejected' : out?.status;
    });
    if (result==='empty') break;
  }
}
export async function relayFetch(req, env, ctx) {
  if (!relayReady(env)) return new Response(null,{status:404});
  const policy = recipientPolicy(env);
  return ingest(req, {
    keys:{[keyId]:{issuer:'cf-source-linkeng',secret:env.RELAY_PILOT_SECRET,domains:policy.domains}},
    origin:env.RELAY_PILOT_ORIGIN,
    accept:async (payload)=>{
      if (!policy.allows(payload.to)) return 'rejected';
      const result=await spool(env).accept(payload);
      // The scheduled scan recovers if the request's background work is interrupted.
      ctx.waitUntil(drainRelay(env,ctx).catch(()=>console.error('Mail relay drain failed')));
      return result;
    },
  });
}
