import { site } from './links.mjs';

// Reads the text, links and attachment names out of an email source. Text that the email hides with styles is kept.

const blocks = new Set('address article blockquote body center dd div dl dt footer form h1 h2 h3 h4 h5 h6 header hr li ol p pre section table td th tr ul'.split(' '));
const entities = new Map(Object.entries({ amp: '&', apos: "'", bull: '•', gt: '>', hellip: '…', ldquo: '“', lsquo: '‘', lt: '<', mdash: '—', ndash: '–', quot: '"', rdquo: '”', rsquo: '’', trade: '™', zwj: '\u200d', zwnj: '\u200c' }));
// Named accents and Greek letters are a common disguise, as in "p&aacute;ssword" or "&rho;assword".
for (const [first, names] of [
  [0xa0, 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'],
  [0x391, 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega'],
  [0x3b1, 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega'],
]) names.split(' ').forEach((name, index) => entities.set(name, String.fromCharCode(first + index)));

export function readEmail(bytes) {
  const part = splitHeaders(bytes.toString('latin1').replace(/^(?:ï»¿|\s)+/, ''));
  const has = name => valuesOf(part, name).length > 0;
  const isSource = ['mime-version', 'content-type', 'received'].some(has);
  const isPasted = !isSource && part.body !== '' && ['from', 'subject'].some(has);
  const content = isSource
    ? readPart(part, 0)
    : { text: decode(isPasted ? Buffer.from(part.body, 'latin1') : bytes), links: [], attachments: [] };
  return { from: header(part, 'from'), replyTo: header(part, 'reply-to'), dmarc: dmarc(part), subject: header(part, 'subject'), ...content };
}

function readPart(part, depth) {
  const nothing = { text: '', links: [], attachments: [] };
  if (depth > 20) return nothing;
  const contentType = valuesOf(part, 'content-type')[0] ?? 'text/plain';
  const type = contentType.split(';')[0].trim().toLowerCase();
  const boundary = parameter(contentType, 'boundary');
  const pieces = type.startsWith('multipart/') && boundary
    ? `\n${part.body}`.split(`\n--${boundary}`).slice(1).filter(piece => !piece.startsWith('--'))
    : [];
  if (pieces.length) {
    const parts = pieces.map(piece => readPart(splitHeaders(piece.replace(/^[^\n]*\n/, '')), depth + 1));
    const shown = type === 'multipart/alternative' && parts.findLast(({ text, links }) => text.trim() || links.length);
    return {
      text: (shown ? [shown] : parts).map(({ text }) => text).join('\n\n'),
      links: (shown ? [shown] : parts).flatMap(({ links }) => links),
      attachments: parts.flatMap(({ attachments }) => attachments),
    };
  }
  const disposition = valuesOf(part, 'content-disposition')[0] ?? '';
  const name = decodeWords(parameter(disposition, 'filename') ?? parameter(contentType, 'name') ?? '');
  const encoding = (valuesOf(part, 'content-transfer-encoding')[0] ?? '').trim().toLowerCase();
  const attached = /^attachment/i.test(disposition);
  if (type === 'message/rfc822' && !attached) return readPart(splitHeaders(transferDecode(part.body, encoding).toString('latin1')), depth + 1);
  if (attached || !/^(?:text\/(?:plain|html)|multipart\/.*)$/.test(type)) return { ...nothing, attachments: name ? [name] : [] };
  const content = decode(transferDecode(part.body, encoding), parameter(contentType, 'charset'));
  return type === 'text/html' || /^\s*(?:<!doctype html|<html)\b/i.test(content)
    ? { ...readHtml(content), attachments: [] }
    : { ...nothing, text: content };
}

function splitHeaders(source) {
  const gap = /\r?\n\r?\n/.exec(source);
  const head = gap ? source.slice(0, gap.index) : source;
  return { lines: head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/), body: gap ? source.slice(gap.index + gap[0].length) : '' };
}

function valuesOf({ lines }, name) {
  return lines.filter(line => line.toLowerCase().startsWith(name + ':')).map(line => line.slice(name.length + 1).trim());
}

// A header that appears twice is ambiguous.
function header(part, name) {
  const values = valuesOf(part, name);
  return values.length === 1 ? decodeWords(values[0].slice(0, 5000)) : null;
}

// What the last mail server recorded about the From domain. Results of other servers can come from the sender.
function dmarc(part) {
  const results = valuesOf(part, 'authentication-results');
  const server = value => site(/^[^\s;]*/.exec(value)[0].toLowerCase());
  const own = results.filter(value => server(value) === server(results[0])).map(decodeWords).join(' ');
  return /\bdmarc=([a-z]+)/i.exec(own)?.[1].toLowerCase() ?? null;
}

function parameter(value, name) {
  const match = new RegExp(`[;\\s]${name}\\*?=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(value);
  return match ? match[1] ?? match[2] : null;
}

function decodeWords(value) {
  return decode(Buffer.from(value, 'latin1'))
    .replace(/(\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?*\s]+)[^?\s]*\?([bq])\?([^?]*)\?=/gi, (_, charset, encoding, text) =>
      decode(encoding.toLowerCase() === 'b' ? Buffer.from(text, 'base64') : unquote(text.replaceAll('_', ' ')), charset));
}

function transferDecode(body, encoding) {
  if (encoding === 'base64') return Buffer.from(body, 'base64');
  return encoding === 'quoted-printable' ? unquote(body.replace(/=[ \t]*\r?\n/g, '')) : Buffer.from(body, 'latin1');
}

const unquote = text => Buffer.from(text.replace(/=([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1');

function decode(bytes, charset) {
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

function readHtml(html) {
  const links = [];
  let text = '';
  let link = null;
  const tokens = /([^<]+)|<(\/?)([a-z][a-z\d]*)([^<>]*)>|<[!?/][^<>]*>|</gi;
  for (const [token, words, closing, tag, attributes] of withoutUnseen(html).matchAll(tokens)) {
    const name = tag?.toLowerCase();
    if (words || token === '<') {
      const shown = unescape(token.replace(/\s+/g, ' '));
      text += shown;
      if (link) link.shown += shown;
    } else if (name) {
      if (name === 'a') link = null;
      const url = !closing && attribute(attributes, name === 'form' ? 'action' : 'href');
      if (url && ['a', 'area', 'form'].includes(name)) links.push({ url, shown: '' });
      if (url && name === 'a') link = links.at(-1);
      if (blocks.has(name)) text += '\n\n';
      else if (name === 'br') text += '\n';
    }
  }
  return { text, links };
}

// Leaves out comments, styles, scripts and the page title. Each can contain the marks of the others.
function withoutUnseen(html) {
  let rest = '';
  let from = 0;
  for (const { 1: name, index } of html.matchAll(/<!--|<(script|style|title)\b/gi)) {
    if (index < from) continue;
    rest += html.slice(from, index);
    const end = new RegExp(name ? `</${name}` : '-->', 'gi');
    end.lastIndex = index + 2;
    if (!end.test(html)) return rest;
    from = name ? end.lastIndex - name.length - 2 : end.lastIndex;
  }
  return rest + html.slice(from);
}

function attribute(attributes, name) {
  const match = new RegExp(`(?:^|[\\s"'/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"']+))`, 'i').exec(attributes);
  return match ? unescape(match[1] ?? match[2] ?? match[3]).replace(/[\t\r\n]/g, '').trim() : null;
}

function unescape(text) {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z][a-z\d]{1,7}));?/gi, (whole, decimal, hex, name) => {
    const code = decimal ? Number(decimal) : parseInt(hex, 16);
    if (name) return entities.get(name) ?? entities.get(name.toLowerCase()) ?? whole;
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}
