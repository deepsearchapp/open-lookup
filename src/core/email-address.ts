import { domainToASCII } from "node:url";
import { isDomainName } from "./domain-name.js";

export interface EmailAddress {
  /** In lower case: "jane@münchen.example". */
  address: string;
  localPart: string;
  /** The DNS name of the domain: "xn--mnchen-3ya.example". */
  domain: string;
}

/** Characters for line breaks and text direction, which are copied along with an address. */
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
const DOMAIN_AT_START = /^[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)+(?![\p{L}\p{M}\p{N}_-])/u;

/** The addresses in a text, each once. "Jane Doe <Jane@example.com>," gives jane@example.com. */
export function readEmailAddresses(text: string): EmailAddress[] {
  const words = withoutMailto(text).normalize("NFKC").replace(INVISIBLE, "").toLowerCase().split(/[\s<>(),;"\\、]+/);
  const found = new Map<string, EmailAddress>();
  for (const word of words.filter((word) => !word.includes("//")).flatMap((word) => word.split(":"))) {
    const [before, after, ...rest] = word.split("@");
    const localPart = before!.replace(/^[^\p{L}\p{N}._+-]+/u, "");
    const name = DOMAIN_AT_START.exec(after ?? "")?.[0];
    if (!name || rest.length > 0 || !/^[^./]+(?:\.[^./]+)*$/.test(localPart) || localPart.length > 64) continue;
    const domain = domainToASCII(name);
    if (isDomainName(domain)) found.set(`${localPart}@${name}`, { address: `${localPart}@${name}`, localPart, domain });
  }
  return [...found.values()];
}

/** The address in a link such as "mailto:jane@example.com?subject=Hello%20Jane". */
function withoutMailto(text: string): string {
  const link = /^\s*mailto:([^?]*)/i.exec(text)?.[1];
  if (link === undefined) return text;
  try {
    return decodeURIComponent(link);
  } catch {
    return link;
  }
}
