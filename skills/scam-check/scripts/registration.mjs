import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';

const bootstrap = 'https://data.iana.org/rdap/dns.json';

// Registries that publish registration dates but are missing from IANA's list.
const unlisted = {
  'https://rdap.identitydigital.services/rdap/': ['ac', 'ag', 'bz', 'gi', 'io', 'lc', 'me', 'mn', 'pr', 'sh', 'vc'],
  'https://cctld.ru/tci-ripn-rdap/': ['ru', 'xn--p1ai'],
  'https://rdap.nic.ch/': ['ch'],
  'https://rdap.nic.kz/': ['kz'],
  'https://rdap.nic.li/': ['li'],
  'https://rdap.nic.so/': ['so'],
  'https://rdap.nic.us/': ['us'],
  'https://rdap.registry.co/co/': ['co'],
  'https://rdap.rnids.rs/': ['rs'],
};

async function readJson(url, signal) {
  const response = await fetch(url, { signal, redirect: 'error', headers: { accept: 'application/rdap+json, application/json' } });
  if (!response.ok) throw new Error('Registry unavailable');
  return response.json();
}

// Only send the exact bare domain supplied for this check. Avoid the broader
// domain lookup because it also requests pages on the site under inspection.
export async function registration(input) {
  const domain = /^[\p{L}\p{N}\p{M}.-]+$/u.test(input) && domainToASCII(input).toLowerCase();
  if (!domain || domain.length > 253 || isIP(domain) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]+$/.test(domain)) {
    throw new Error('Expected a bare public domain without a URL, address or path.');
  }
  const tld = domain.split('.').at(-1);
  const signal = AbortSignal.timeout(10000);
  const result = { domain, checkedAt: new Date().toISOString(), source: bootstrap, status: 'unknown' };
  try {
    const { services } = await readJson(bootstrap, signal);
    const service = services.find(([suffixes]) => suffixes.includes(tld));
    const base = service
      ? service[1].find(url => url.startsWith('https://'))
      : Object.keys(unlisted).find(url => unlisted[url].includes(tld));
    if (!base) return result;
    result.source = new URL('domain/' + domain, base.replace(/\/?$/, '/')).href;
    const record = await readJson(result.source, signal);
    if (record.ldhName?.toLowerCase() !== domain) return result;
    const date = record.events?.find(event => event.eventAction === 'registration')?.eventDate;
    if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d(?:T|$)/.test(date)) return result;
    const elapsed = Date.parse(result.checkedAt) - Date.parse(date);
    if (!Number.isFinite(elapsed) || elapsed < 0) return result;
    return { ...result, status: 'found', registeredAt: new Date(date).toISOString(), ageDays: Math.floor(elapsed / 86400000) };
  } catch {
    return result;
  }
}
