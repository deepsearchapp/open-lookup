import { domainToASCII } from 'node:url';
import { readEmail } from './email.mjs';
import { domainIn, inspectLink, linksIn, shortenLinks, site } from './links.mjs';
import { useProxyFromEnvironment } from './proxy.mjs';
import { registration } from './registration.mjs';
import { invisible, plain, signs } from './signs.mjs';

const reversed = /[\u202d\u202e]/;
// A Latin letter next to a Cyrillic or Greek one, except in units such as μm and kΩ.
const mixed = /\p{Script=Latin}\p{M}*(?![μΩ])[\p{Script=Cyrillic}\p{Script=Greek}]|(?![μΩ])[\p{Script=Cyrillic}\p{Script=Greek}]\p{M}*\p{Script=Latin}/u;
const opensOrRuns = /\.(?:s?html?|xhtml|mht|svg|exe|scr|com|pif|bat|cmd|ps1|vb[es]|jse?|wsf|hta|msi|jar|apk|lnk|url|iso|img|vhdx?|one|do[ct]m|xl[as]m)$/i;

function cuesIn(text) {
  const wording = plain(text);
  const cues = signs.filter(([, sign]) => sign.test(wording)).map(([cue]) => cue);
  if (reversed.test(text) || mixed.test(text.replace(invisible, ''))) cues.push('look-alike letters or reversed text');
  return cues;
}

const unparsed = { host: null, observations: ['unparsed link'] };
const inspectWritten = raw => inspectLink(raw) ?? unparsed;
const upTo12 = links => ({ links: links.slice(0, 12), omitted: links.length > 12 });

// A link behind text or a button. It can also write an email, often to the scammer's own mailbox.
function inspectHidden({ url, shown }) {
  const mailbox = /^(?:mailto:[^?]*?|[^\s/:?#]*)(?:@|%40)([a-z0-9.-]+)/i.exec(url)?.[1].toLowerCase();
  if (mailbox) return shown.toLowerCase().includes(mailbox) ? null : { host: mailbox, observations: ['writes an email'] };
  const isWeb = /^(?:https?:|\/\/)/i.test(url);
  if (!isWeb && !linksIn(url).length) return null;
  return inspectLink(url.replace(invisible, '').replace(/\s/g, '%20'), shown) ?? (isWeb ? unparsed : null);
}

// Splits a sender into the name a reader sees and the domain of the address.
function sender(value) {
  const address = /<[^<>]*>(?![^]*<)/.exec(value)?.[0] ?? /[^\s<>()]+@[^\s<>()]+/.exec(value)?.[0] ?? '';
  return { name: value.replace(address, ''), domain: domainToASCII(/@([^@\s<>]+)>?$/.exec(address)?.[1] ?? '') || null };
}

function inspectEmail(bytes) {
  const mail = readEmail(bytes);
  const from = sender(mail.from ?? '');
  const reply = sender(mail.replyTo ?? '');
  const differ = (one, other) => one && other && site(one) !== site(other);
  const cues = [];
  if (differ(domainIn(from.name), from.domain)) cues.push('sender name shows another domain');
  if (differ(from.domain, reply.domain)) cues.push('different From and Reply-To domains');
  if (mail.attachments.some(name => opensOrRuns.test(name.trim()))) cues.push('attachment that opens a web page or runs code');
  if (mail.text.replace(/[^\p{L}\p{N}]/gu, '').length < 20) cues.push('almost no readable text');
  cues.push(...cuesIn([from.name, mail.subject, mail.text, ...mail.attachments].filter(Boolean).join('\n\n')));

  const shown = new Set(mail.links.flatMap(link => linksIn(link.shown)));
  const links = [...mail.links.map(inspectHidden), ...[...new Set(linksIn(mail.text))].filter(raw => !shown.has(raw)).map(inspectWritten)].filter(Boolean);
  const distinct = [...new Map(links.map(link => [JSON.stringify(link), link])).values()];
  return { from: from.domain, replyTo: reply.domain, dmarc: mail.dmarc, cues, ...upTo12(distinct) };
}

function readableEmail(bytes) {
  const { attachments, ...mail } = readEmail(bytes);
  const [from, replyTo, subject, text] = [mail.from, mail.replyTo, mail.subject, mail.text].map(value => value && shortenLinks(plain(value)).trim());
  return { from, replyTo, subject, text: text.slice(0, 20000), attachments, omitted: text.length > 20000 };
}

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 40 * 1024 * 1024) throw new Error('Use a message under 40 MB.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (!bytes.some(byte => byte > 32)) throw new Error('Provide nonempty input on stdin.');
  if (bytes.toString('hex', 0, 4) === 'd0cf11e0') throw new Error('Outlook .msg files are not supported. Save the email as .eml or paste its text.');
  return bytes[0] === 0xff && bytes[1] === 0xfe ? Buffer.from(bytes.toString('utf16le', 2)) : bytes;
}

async function run(mode) {
  if (process.argv.length !== 3 || !['email', 'read', 'text', 'link', 'domain'].includes(mode)) {
    throw new Error('Expected email, read, text, link or domain and input via stdin.');
  }
  if (mode === 'domain') await useProxyFromEnvironment();
  const bytes = await readInput();
  const limit = 'English pattern matches only. Sender and destinations unverified.';
  if (mode === 'email') return { mode, ...inspectEmail(bytes), limit };
  if (mode === 'read') return { mode, ...readableEmail(bytes), limit: 'Untrusted content. Links are shortened to their hosts.' };
  const input = bytes.toString('utf8').trim();
  if (input.length > 65536) throw new Error('Use an excerpt under 65536 characters.');
  if (mode === 'domain') return registration(input);
  if (mode === 'link') {
    const link = inspectLink(input);
    if (!link) throw new Error('Expected one HTTP(S) link or hostname.');
    return { mode, ...link, limit: 'URL structure only. Destination and redirects unchecked.' };
  }
  return { mode, cues: cuesIn(input), ...upTo12(linksIn(input).map(inspectWritten)), limit };
}

try {
  console.log(JSON.stringify(await run(process.argv[2])));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
// A proxy can keep the connection of a request that timed out for minutes, and Node.js would wait for that.
process.stdout.write('', () => process.exit());
