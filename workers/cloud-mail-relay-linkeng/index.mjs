import { relayEmail } from '../../mail-worker/src/relay/bridge.mjs';
import { recipientPolicy } from '../../mail-worker/src/relay/recipients.mjs';
export default {
 async email(message, env) {
   const policy = recipientPolicy(env);
   if (!policy.domains.length || !env.RELAY_PILOT_ORIGIN || !/^[a-f0-9]{64}$/u.test(env.RELAY_PILOT_SECRET ?? '')) {
     throw new Error('Mail relay is not configured');
   }
   if (!policy.allows(message.to)) {
     message.setReject('Not a pilot mailbox'); return;
   }
   try {
     await relayEmail(message, {url:new URL('/_mail-relay/v1', env.RELAY_PILOT_ORIGIN).href,keyId:'linkeng-pilot',secret:env.RELAY_PILOT_SECRET});
   } catch (error) {
     console.error({ event: 'relay_email_failed', errorType: error instanceof TypeError ? 'TypeError' : 'Error' });
     throw error;
   }
 },
};
