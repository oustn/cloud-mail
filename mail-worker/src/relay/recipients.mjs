const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export function recipientDomain(address) {
  if (typeof address !== 'string' || !/^[^@\s]+@[^@\s]+$/u.test(address)) return null;
  const domain = address.slice(address.indexOf('@') + 1).toLowerCase();
  return domainPattern.test(domain) ? domain : null;
}

export function recipientPolicy(env) {
  const mailbox = typeof env.RELAY_PILOT_MAILBOX === 'string' ? env.RELAY_PILOT_MAILBOX.trim().toLowerCase() : '';
  const mailboxDomain = recipientDomain(mailbox);
  const allowed = env.RELAY_ALLOWED_DOMAINS;
  if (allowed !== undefined && (!Array.isArray(allowed) || !allowed.every(d => typeof d === 'string' && domainPattern.test(d)))) {
    throw new TypeError('RELAY_ALLOWED_DOMAINS must be an array of lowercase DNS names');
  }
  const catchAll = new Set(allowed ?? []);
  const allowsUnassigned = address => catchAll.has(recipientDomain(address));
  const allows = address => allowsUnassigned(address) || (!!mailboxDomain && address?.toLowerCase() === mailbox);
  return { allows, allowsUnassigned, domains: [...new Set([...catchAll, ...(mailboxDomain ? [mailboxDomain] : [])])] };
}
