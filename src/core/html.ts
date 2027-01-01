export interface PageHead {
  title: string | null;
  description: string | null;
  canonicalUrl: string | null;
}

/** Elements whose content is text, so that a "<title>" in there is not the page's own. */
const TEXT_ELEMENTS = new Set(["script", "style", "textarea", "iframe", "noembed", "noframes", "xmp"]);

const LATIN_1 =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const GREEK =
  "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega - - - - - - - alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega";
const OTHERS =
  "quot=\" amp=& apos=' lt=< gt=> OElig=Œ oelig=œ Scaron=Š scaron=š Yuml=Ÿ fnof=ƒ circ=ˆ tilde=˜ thetasym=ϑ upsih=ϒ piv=ϖ ensp=\u2002 emsp=\u2003 thinsp=\u2009 zwnj=\u200c zwj=\u200d lrm=\u200e rlm=\u200f ndash=– mdash=— lsquo=‘ rsquo=’ sbquo=‚ ldquo=“ rdquo=” bdquo=„ dagger=† Dagger=‡ bull=• hellip=… permil=‰ prime=′ Prime=″ lsaquo=‹ rsaquo=› oline=‾ frasl=⁄ euro=€ image=ℑ weierp=℘ real=ℜ trade=™ alefsym=ℵ larr=← uarr=↑ rarr=→ darr=↓ harr=↔ crarr=↵ lArr=⇐ uArr=⇑ rArr=⇒ dArr=⇓ hArr=⇔ forall=∀ part=∂ exist=∃ empty=∅ nabla=∇ isin=∈ notin=∉ ni=∋ prod=∏ sum=∑ minus=− lowast=∗ radic=√ prop=∝ infin=∞ ang=∠ and=∧ or=∨ cap=∩ cup=∪ int=∫ there4=∴ sim=∼ cong=≅ asymp=≈ ne=≠ equiv=≡ le=≤ ge=≥ sub=⊂ sup=⊃ nsub=⊄ sube=⊆ supe=⊇ oplus=⊕ otimes=⊗ perp=⊥ sdot=⋅ lceil=⌈ rceil=⌉ lfloor=⌊ rfloor=⌋ lang=⟨ rang=⟩ loz=◊ spades=♠ clubs=♣ hearts=♥ diams=♦ vert=|";

/** The character names of HTML 4, plus &apos; and &vert;. */
const NAMED = new Map<string, string>([
  ...LATIN_1.split(" ").map((name, i): [string, string] => [name, String.fromCharCode(0xa0 + i)]),
  ...GREEK.split(" ").map((name, i): [string, string] => [name, String.fromCharCode(0x391 + i)]),
  ...OTHERS.split(" ").map((pair): [string, string] => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
]);

/**
 * What windows-1252 has at 0x80 to 0x9f, such as curly quotes. The TextDecoder of some
 * Node versions, 20.20 and 24.4 among them, returns control characters there instead.
 */
const WINDOWS_1252 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

/** Replaces character references such as &#8211; and &eacute; once, so "&amp;lt;" stays "&lt;". */
export function decodeEntities(text: string): string {
  return text.replace(/&(?:#(?:x([0-9a-f]{1,8})|(\d{1,9}));?|([a-z][a-z0-9]{1,8});)/gi, (whole, hex, decimal, name) => {
    if (name) return NAMED.get(name) ?? whole;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252[code - 0x80]!;
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
  });
}

function decoderFor(label: string | undefined) {
  try {
    return label ? new TextDecoder(label) : null;
  } catch {
    return null;
  }
}

/**
 * Decodes a page. Text that is valid UTF-8 is read as UTF-8 whatever the page says about itself.
 * Anything else follows the HTTP header and then the page's own <meta charset>.
 */
export function decodeHtml(bytes: Uint8Array, contentType: string): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);

  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 4_096));
  const declared = [
    /charset\s*=\s*["']?([\w:.-]+)/i.exec(contentType)?.[1],
    /<meta[^>]+charset\s*=\s*["']?\s*([\w:.-]+)/i.exec(start)?.[1],
  ].map((label) => decoderFor(label));

  // ISO-2022-JP uses ASCII bytes only, so it looks like valid UTF-8.
  const japanese = declared.find((decoder) => decoder?.encoding === "iso-2022-jp");
  if (japanese) return japanese.decode(bytes);
  try {
    // The page may be cut off in the middle of a character, which is what "stream" allows.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
  } catch {
    const legacy = declared.find((decoder) => decoder && !decoder.encoding.startsWith("utf-"));
    const decoder = legacy ?? (declared.some(Boolean) ? null : decoderFor("windows-1252")) ?? new TextDecoder();
    const text = decoder.decode(bytes);
    return decoder.encoding === "windows-1252"
      ? text.replace(/[\u0080-\u009f]/g, (char) => WINDOWS_1252[char.charCodeAt(0) - 0x80]!)
      : text;
  }
}

interface Tag {
  name: string;
  attributes: Map<string, string>;
  /** Where the tag's content starts. */
  end: number;
}

/** The start tags of a page, without those in comments, scripts, other text elements and drawings. */
function* startTags(html: string): Generator<Tag> {
  const opening = /<(?:!--|([a-z][^\s/>]*))/gi;
  const attribute = /[\s/]*([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'][^\s>]*)))?/y;
  let openDrawing = false;
  for (let match = opening.exec(html); match; match = opening.exec(html)) {
    if (!match[1]) {
      const end = html.indexOf("-->", match.index + 2);
      if (end < 0) return;
      opening.lastIndex = end + 3;
      continue;
    }
    const name = match[1].toLowerCase();
    const attributes = new Map<string, string>();
    let at = opening.lastIndex;
    for (;;) {
      attribute.lastIndex = at;
      const found = attribute.exec(html);
      if (!found) break;
      at = attribute.lastIndex;
      const key = found[1]!.toLowerCase();
      if (!attributes.has(key)) attributes.set(key, decodeEntities(found[2] ?? found[3] ?? found[4] ?? ""));
    }
    const end = html.indexOf(">", at) + 1;
    if (end === 0) return;
    opening.lastIndex = end;
    yield { name, attributes, end };

    const drawing = name === "svg" && !openDrawing;
    if (!TEXT_ELEMENTS.has(name) && !drawing) continue;
    const closing = new RegExp(`</${name}(?=[\\s/>])`, "gi");
    closing.lastIndex = end;
    if (closing.test(html)) opening.lastIndex = closing.lastIndex;
    else if (drawing) openDrawing = true;
    else return;
  }
}

function clean(text: string, limit: number): string | null {
  const line = text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return line.slice(0, limit).replace(/[\ud800-\udbff]$/, "").trim() || null;
}

/** The title, description and canonical address that a web page gives itself. */
export function readPage(bytes: Uint8Array, contentType: string, url: string): PageHead {
  const html = decodeHtml(bytes, contentType);
  const page: PageHead = { title: null, description: null, canonicalUrl: null };
  if (!contentType.includes("html") && !/<title/i.test(html)) return page;

  let titleSeen = false;
  let shared: string | null = null;
  for (const { name, attributes, end } of startTags(html)) {
    if (name === "title" && !titleSeen) {
      titleSeen = true;
      const close = html.slice(end).search(/<\/title[\s/>]/i);
      if (close >= 0) page.title = clean(decodeEntities(html.slice(end, end + close)), 180);
    } else if (name === "meta") {
      const labels = [attributes.get("name"), attributes.get("property")].map((label) => label?.trim().toLowerCase());
      if (labels.includes("description")) page.description ??= clean(attributes.get("content") ?? "", 260);
      if (labels.includes("og:description")) shared ??= clean(attributes.get("content") ?? "", 260);
    } else if (name === "link" && !page.canonicalUrl) {
      const href = clean(attributes.get("href") ?? "", 2_000);
      if (href && attributes.get("rel")?.toLowerCase().split(/\s+/).includes("canonical")) page.canonicalUrl = absolute(href, url);
    }
    if (page.title && page.description && page.canonicalUrl) break;
  }
  page.description ??= shared;
  return page;
}

function absolute(href: string, base: string): string | null {
  if (/^https?:\/\//i.test(href)) return href;
  try {
    const url = new URL(href, base);
    return url.protocol.startsWith("http") ? url.href : null;
  } catch {
    return null;
  }
}
