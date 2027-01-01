import { isIP } from 'node:net';

// Services whose name says nothing about who made the page behind a link.
const services = new Map([
  ['shortened link', 'bit.do bit.ly bitly.ws buff.ly cutt.ly goo.gl is.gd lnkd.in ow.ly qrco.de rb.gy rebrand.ly s.id shorturl.at shrtco.de t.co t.ly tiny.cc tinyurl.com tinyurl.ph urlz.fr v.gd vk.sv zpr.io'],
  ['hosting that anyone can use', '000webhostapp.com 4everland.app amazonaws.com amplifyapp.com appspot.com arweave.net awsapprunner.com backblazeb2.com blogspot.com bubbleapps.io cf-ipfs.com cloudflare-ipfs.com cloudfront.net cloudwaysapps.com digitaloceanspaces.com duckdns.org dweb.link edgeone.app firebaseapp.com firebasestorage.googleapis.com fleek.co glitch.me infura-ipfs.io ipfs.io netlify.app on-fleek.app pages.dev plesk.page r2.dev replit.app run.app sites.google.com sslip.io storage.googleapis.com translate.goog vercel.app w3s.link web.app webflow.io weebly.com windows.net wixsite.com workers.dev'],
  ['opens a chat', 'chat.whatsapp.com t.me telegram.me wa.me'],
].flatMap(([observation, hosts]) => hosts.split(' ').map(host => [host, observation])));

// Endings that are clearly part of a name. Others, as in "today.Click" or "he.re", need a path to count as a link.
const endings = '(?:ac|com?|gov|net|org)\\.[a-z]{2}|app|biz|cc|com|edu|gov|icu|info|net|online|org|site|top|vip|xyz';
const labels = '(?:[A-Za-z\\d][\\w-]*\\.){1,126}';
const domain = `${labels}(?:${endings}|${endings.toUpperCase()})(?![\\w@-]|\\.[a-z\\d])`;
// Not in the middle of a name or an email address.
const start = '(?=[A-Za-z\\d])(?<![A-Za-z\\d][_-]*|[A-Za-z\\d]\\.|[\\w.+-]@)';
const written = new RegExp(`[Hh][Tt][Tt][Pp][Ss]?://[^\\s<>"']+|${start}(?:[Ww]{3}\\.[^\\s<>"']+|${labels}[A-Za-z]{2,}(?::\\d+)?/[^\\s<>"']*|${domain})`, 'g');

// Finds links as people write them, with or without https://, and leaves out punctuation that follows them.
export const linksIn = text => [...text.matchAll(written)].map(([link]) => link.replace(/(?<=[\p{L}\p{N}/])[^\p{L}\p{N}/]+$/u, ''));

// Leaves only the host of each link, without the parts that can identify the reader.
export const shortenLinks = text => text.replace(written, link => `[${inspectLink(link)?.host ?? 'unparsed link'}]`);

export const domainIn = text => new RegExp(domain).exec(text)?.[0].toLowerCase();

// The registered part of a host, close enough to compare two hosts.
export const site = host => host.split('.').slice(/\.(?:ac|com?|edu|gob?|gov|net|org?)\.[a-z]{2}$/.test(host) ? -3 : -2).join('.');

// Endings that make the start of a host look like another site, as in "bank.com-login.example" or "www.bank.co.uk.example".
const familiar = '(?:ac|com?|edu|gov|net|org)\\.[a-z]{2}|com|edu|gov|net|org';
// Ordinary subdomains name countries too, as in "blog.de.example.com" or "s3.ca-central-1.example.com".
const country = '(?<!(?:^|\\.)(?:app|blog|click|email|links?|mail|news|shop|store|url)\\.)'
  + '(?:(?:au|be|ca|de|es|fr|ie|it|nl|pl|pt|uk)(?=\\.)|(?:au|be|ca|de|es|fr|ie|nl|pl|uk)(?=-[^.]+\\.[^.]+$))';
const otherSite = new RegExp(`^(?:www\\d*\\.)?((?!www\\d*\\.)(?:[a-z\\d-]+\\.)*?[a-z\\d-]{2,}\\.(?:${familiar}|${country}))[.-](?![a-z]{2}\\.[a-z]{2}$)[^.]+\\.[^.]`);

// Compares the host of a link with the address its text shows, as in an email.
export function inspectLink(raw, text = '') {
  const hasScheme = /^https?:/i.test(raw);
  if (/[\s\\]/.test(raw) || (!hasScheme && /^\/[^/]|:\/\//.test(raw))) return null;
  try {
    const url = new URL(hasScheme ? raw : 'https://' + raw);
    const host = url.hostname.replace(/\.$/, '');
    const ip = isIP(host.replace(/^\[|\]$/g, ''));
    if (!ip && (!host.includes('.') || host.length > 253 || !/^[a-z0-9._-]+$/.test(host))) return null;
    const observations = [];
    if (url.username || url.password) observations.push('text before @ can disguise the host');
    const pretended = otherSite.exec(host)?.[1];
    if (pretended) observations.push(`looks like ${site(pretended)} but is another site`);
    if (ip) observations.push('numeric address');
    if (host.split('.').some(label => label.startsWith('xn--'))) observations.push('internationalized domain');
    if (url.protocol === 'http:') observations.push('plain HTTP');
    if (url.port) observations.push('nondefault port');
    const service = host.split('.').map((_, index, parts) => services.get(parts.slice(index).join('.'))).find(Boolean);
    if (service) observations.push(service);
    const hosts = [host, ...hostsInside(url)];
    const isNew = other => other && hosts.every(known => site(known) !== site(other));
    for (const inner of hosts.slice(1)) if (site(inner) !== site(host)) observations.push('contains a link to ' + inner);
    const claimed = linksIn(text).map(link => inspectLink(link)?.host).find(isNew);
    if (claimed) observations.push('text shows ' + claimed);
    return { host, observations };
  } catch {
    return null;
  }
}

// Redirects and mail filters often carry the destination inside the link.
function hostsInside({ pathname, search, hash }) {
  let rest = pathname + search + hash;
  for (let round = 0; round < 3; round++) rest = rest.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  for (const [encoded] of rest.matchAll(/aHR0c[\w+/-]+/g)) rest += ' ' + Buffer.from(encoded, 'base64').toString('latin1');
  return new Set([...rest.matchAll(/(?:https?:\/\/?|\/amp\/s\/)((?:[a-z0-9-]+\.){1,126}[a-z]{2,})/gi)].map(([, host]) => host.toLowerCase()).slice(0, 3));
}
