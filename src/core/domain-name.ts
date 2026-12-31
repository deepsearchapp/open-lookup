import { domainToASCII, domainToUnicode } from "node:url";

/** The DNS name in a domain or web address. "https://www.münchen.de/x" gives "xn--mnchen-3ya.de". */
export function normalizeDomain(input: string): string {
  const trimmed = input.trim().toLowerCase();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      // fall through
    }
  }
  const name = trimmed
    .replace(/^www\./, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
  return domainToASCII(name) || name;
}

export function isDomainName(name: string): boolean {
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(name);
}

/** The names a registry can know a domain by, shortest first: "stripe.com" for "docs.stripe.com". */
export function registeredNames(domain: string): string[] {
  const labels = domain.split(".");
  const names = labels.slice(1).map((_, i) => labels.slice(-i - 2).join("."));
  return names.length > 1 && /^(?:com?|org|net|gov|edu|ac)\.[a-z]{2}$/.test(names[0]!) ? names.slice(1) : names;
}

/** The name in a domain: "stripe" for "docs.stripe.com". */
export function nameInDomain(domain: string): string {
  return domainToUnicode(registeredNames(domain)[0]!.split(".")[0]!);
}
