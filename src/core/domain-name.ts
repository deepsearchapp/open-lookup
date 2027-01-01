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

const COUNTRIES = new Intl.DisplayNames(["en"], { type: "region" });

/** Whether a text is a name such as E.ON, J.Crew or Dr.Oetker: initials, a capital and no common ending. */
export function isNameWithInitials(text: string): boolean {
  const ending = /^(?:\p{L}{1,2}\.)+(\p{Lu}[\p{L}\p{N}-]*)$/u.exec(text.trim())?.[1]?.toUpperCase();
  if (!ending) return false;
  return /^[A-Z]{2}$/.test(ending) ? COUNTRIES.of(ending) === ending : !/^(?:APP|BIZ|COM|DEV|INFO|NET|ONLINE|ORG|SHOP|STORE|XYZ)$/.test(ending);
}

/** The names a registry can know a domain by, shortest first: "stripe.com" for "docs.stripe.com". */
export function registeredNames(domain: string): string[] {
  const labels = domain.split(".");
  const names = labels.slice(1).map((_, i) => labels.slice(-i - 2).join("."));
  return names.length > 1 && /^(?:com?|org|net|gov|edu|ac)\.[a-z]{2}$/.test(names[0]!) ? names.slice(1) : names;
}

/** Common endings that domains share besides the ones above, such as gouv.fr, or.jp and bank.in. */
const SHARED_ENDING =
  /^(?:(?:ad|ed|go|gob|gouv|govt|gr|gub|gv|in|jus|lg|mil|my|ne|nhs|or|sch)\.[a-z]{2}|(?:bank|nic|res)\.in)$/;

/** The name in a domain: "stripe" for "docs.stripe.com". */
export function nameInDomain(domain: string): string {
  const [name, longer] = registeredNames(domain);
  return domainToUnicode((longer && SHARED_ENDING.test(name!) ? longer : name!).split(".")[0]!);
}
