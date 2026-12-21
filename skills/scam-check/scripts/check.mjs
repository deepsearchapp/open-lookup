import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { registration } from './registration.mjs';

const rules = [
  ['time pressure', /\b(urgent(?:ly)?|immediately|final (notice|warning)|within \d+ (minutes?|hours?)|act now)\b/i],
  ['threat of losing access', /\b(account|access|card)\b.{0,40}\b(suspended|blocked|locked|disabled|closed)\b/i],
  ['request for a secret', /(?<!\bnever |\bnot |\bdon['’]t |\bwon['’]t )\b(send|share|reply|tell|enter|confirm|provide|forward|read)\b[^.?!\n]{0,50}\b(password|pin|otp|passcode|verification code|one[- ]time code|seed phrase)\b/i],
  ['unusual payment method', /\b(gift cards?|bitcoin|crypto(?:currency)?|wire transfer)\b/i],
  ['delivery fee', /\b(package|parcel|delivery|redelivery)\b.{0,60}\b(fee|pay|payment|postage)\b/i],
  ['remote access software', /\b(anydesk|teamviewer|quick assist)\b/i],
  ['hidden or direction-changing character', /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/],
];

function inspectLink(raw) {
  const hasScheme = /^https?:\/\//i.test(raw);
  if (/[\s\\]/.test(raw) || (!hasScheme && raw.includes('://'))) return null;
  try {
    const url = new URL(hasScheme ? raw : 'https://' + raw);
    const host = url.hostname.replace(/\.$/, '');
    const ip = isIP(host.replace(/^\[|\]$/g, ''));
    if (!ip && (!host.includes('.') || !/^[a-z0-9.-]+$/.test(host))) return null;
    const observations = [];
    if (url.username || url.password) observations.push('text before @ can disguise the host');
    if (ip) observations.push('numeric address');
    if (host.split('.').some(label => label.startsWith('xn--'))) observations.push('internationalized domain');
    if (url.protocol === 'http:') observations.push('plain HTTP');
    if (url.port) observations.push('nondefault port');
    if (['bit.ly', 't.co', 'tinyurl.com', 'is.gd', 'ow.ly'].includes(host)) observations.push('shortened link');
    return { host, observations };
  } catch {
    return null;
  }
}

// A simple visible header comparison, without attempting MIME or authentication.
function headerDomain(headers, name) {
  const lines = headers.filter(line => line.toLowerCase().startsWith(name + ':'));
  if (lines.length !== 1) return null;
  const value = lines[0].split(':').slice(1).join(':').trim();
  const address = value.match(/<([^<>]+)>$/)?.[1] ?? value;
  const domain = address.match(/^[^@\s<>]+@([a-z0-9.-]+)$/i)?.[1];
  return domain ? domainToASCII(domain) : null;
}

function message(mode, input) {
  const links = [];
  let omitted = false;
  for (const match of input.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi)) {
    if (links.length === 12) {
      omitted = true;
      break;
    }
    links.push(inspectLink(match[0].replace(/[.,;!?)\]]+$/, '')) ?? { host: null, observations: ['unparsed link'] });
  }
  const normalized = input.replace(/[ \t]+/g, ' ');
  const cues = rules.filter(([, rule]) => rule.test(normalized)).map(([cue]) => cue);
  if (mode === 'email') {
    const headers = input.split(/\r?\n\r?\n/, 1)[0].split(/\r?\n/);
    const from = headerDomain(headers, 'from');
    const reply = headerDomain(headers, 'reply-to');
    if (from && reply && from !== reply) cues.push('different From and Reply-To domains');
  }
  return { cues, links, omitted };
}

async function run(mode) {
  if (process.argv.length !== 3 || !['email', 'text', 'link', 'domain'].includes(mode)) {
    throw new Error('Expected email, text, link or domain and input via stdin.');
  }
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 65536) throw new Error('Use an excerpt under 65536 characters.');
  }
  input = input.trim();
  if (!input) throw new Error('Provide nonempty input on stdin.');
  if (mode === 'domain') return registration(input);
  if (mode === 'link') {
    const link = inspectLink(input);
    if (!link) throw new Error('Expected one HTTP(S) link or hostname.');
    return { mode, ...link, limit: 'URL structure only. Destination and redirects unchecked.' };
  }
  return { mode, ...message(mode, input), limit: 'English pattern matches only. Sender and destinations unverified.' };
}

try {
  console.log(JSON.stringify(await run(process.argv[2])));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
