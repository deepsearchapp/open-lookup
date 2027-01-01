import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { findPhoneNumbersInText } from "libphonenumber-js/max";
import type { LookupKind } from "../types.js";
import { accountBehind, shortAddress } from "./account-links.js";
import { isDomainName, isNameWithInitials, normalizeDomain } from "./domain-name.js";
import { readEmailAddresses } from "./email-address.js";
import { isCoordinates, isStreetAddress } from "./street-address.js";

export interface DetectionResult {
  kind: LookupKind;
  normalized: string;
  confidence: number;
  reason: string;
}

const VIN_REGEX = /^[A-HJ-NPR-Z0-9]{17}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const IMAGE_EXT_REGEX = /\.(?:jpe?g|png|webp|tiff?|heic|heif|avif|gif)$/i;
const HANDLE_REGEX = /^@?[a-z0-9][a-z0-9._-]{0,38}$/i;
const PHONE_CHARS_REGEX = /^[\d\s()+.,;|‐-―/-]{7,}(?:(?:ext\.?|x|#)\s*\d{1,6})?$/i;
/** Words that web pages often put before a phone number, and words between two numbers. */
const PHONE_WORDS = new RegExp(
  `(?<!\\p{L})(?:${[
    "t[eé]l[a-zéó]*", "tlf", "[tpfm](?=[\\s.:])", "phone(?: number)?", "fone", "ph", "mob(?:ile?)?", "cell", "gsm", "fax", "faks", "call(?: us)?(?: now)?", "contact(?: us)?",
    "hotline", "toll[ -]free", "whatsapp", "тел\\p{L}*", "моб", "факс", "τηλ\\p{L}*", "(?:số )?điện thoại", "(?<=\\d )(?:or|and|oder|und|ou|et)(?= )",
  ].join("|")})(?!\\p{L})[\\s.:]*|\\p{L}{0,6}(?:电话|電話|手机|热线|传真|傳真|전화|팩스|โทร)\\p{L}{0,6}[\\s.:]*`,
  "giu",
);

export function detectLookupKind(rawInput: string): DetectionResult {
  const trimmed = rawInput.trim();

  // 1. Local image file path
  if ((IMAGE_EXT_REGEX.test(trimmed) && !/^https?:\/\//i.test(trimmed)) || looksLikeLocalPath(trimmed)) {
    if (IMAGE_EXT_REGEX.test(trimmed) || existsSync(trimmed)) {
      return {
        kind: "photo",
        normalized: trimmed,
        confidence: 0.98,
        reason: "Input is a local file path or image filename.",
      };
    }
  }

  // 2. Link to an account, an image or another web page
  const account = accountBehind(trimmed);
  if (account && !IMAGE_EXT_REGEX.test(shortAddress(trimmed))) {
    return {
      kind: "handle",
      normalized: account.address,
      confidence: 0.94,
      reason: `Input is a link to the account "${account.account}".`,
    };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (IMAGE_EXT_REGEX.test(parsed.pathname)) {
        return {
          kind: "photo",
          normalized: trimmed,
          confidence: 0.95,
          reason: "Input is an HTTP(S) URL pointing to an image file.",
        };
      }
      return {
        kind: "domain",
        normalized: parsed.hostname.toLowerCase().replace(/^www\./, ""),
        confidence: 0.92,
        reason: "Input is a web URL; extracted its domain.",
      };
    } catch {
      // fall through
    }
  }

  // 3. Email address, alone or in a text such as "Jane Doe <jane@example.com>"
  const emails = readEmailAddresses(trimmed);
  if (emails.length > 0 || EMAIL_REGEX.test(trimmed)) {
    return {
      kind: "email",
      normalized: emails.length === 1 ? emails[0]!.address : trimmed,
      confidence: 0.99,
      reason: emails.length > 1 ? `Input holds ${emails.length} email addresses.` : "Input holds an email address.",
    };
  }

  // 4. Explicit @handle
  if (trimmed.startsWith("@") && isHandle(trimmed)) {
    return {
      kind: "handle",
      normalized: trimmed.slice(1),
      confidence: 0.96,
      reason: "Input starts with '@' handle prefix.",
    };
  }

  // 5. 17-character VIN (must contain at least one letter and one digit to avoid matching 17-digit numbers or plain words)
  const compactUpper = trimmed.replace(/[\s-]/g, "").toUpperCase();
  if (
    compactUpper.length === 17 &&
    VIN_REGEX.test(compactUpper) &&
    /[A-Z]/.test(compactUpper) &&
    /\d/.test(compactUpper) &&
    !trimmed.includes(" ")
  ) {
    return {
      kind: "vin",
      normalized: compactUpper,
      confidence: 0.95,
      reason: "Input is a 17-character ISO 3779 VIN candidate.",
    };
  }

  // 6. Coordinates, which Nominatim resolves to a place
  if (isCoordinates(trimmed)) {
    return {
      kind: "address",
      normalized: trimmed,
      confidence: 0.95,
      reason: "Input is a latitude and longitude.",
    };
  }

  // 7. IP address, reported as an invalid domain because no lookup covers IP addresses
  if (isIP(trimmed)) {
    return {
      kind: "domain",
      normalized: trimmed,
      confidence: 0.95,
      reason: "Input is an IP address, and open-lookup only looks up domain names.",
    };
  }

  // 8. Phone number
  if (holdsPhoneNumber(trimmed)) {
    return {
      kind: "phone",
      normalized: trimmed,
      confidence: 0.93,
      reason: "Input contains a phone number pattern.",
    };
  }

  // 9. Bare domain name
  const domain = normalizeDomain(trimmed);
  if (!trimmed.includes(" ") && isDomainName(domain) && !isNameWithInitials(trimmed)) {
    return {
      kind: "domain",
      normalized: domain,
      confidence: 0.94,
      reason: "Input matches a DNS domain name.",
    };
  }

  // 10. Street address
  if (isStreetAddress(trimmed)) {
    return {
      kind: "address",
      normalized: trimmed,
      confidence: 0.85,
      reason: "Input matches a street, house number or postcode pattern.",
    };
  }

  // 11. Lowercase token with username punctuation or digits. A capital, as in T-Mobile or 3M, suggests a company.
  if (isHandle(trimmed) && /[._-\d]/.test(trimmed) && !/[A-Z]/.test(trimmed)) {
    return {
      kind: "handle",
      normalized: trimmed,
      confidence: 0.72,
      reason: "Single identifier token with username punctuation/digits.",
    };
  }

  // 12. Default to company lookup
  return {
    kind: "company",
    normalized: trimmed,
    confidence: 0.65,
    reason: "Defaulting multi-word or organization name to company registry lookup.",
  };
}

export function isHandle(input: string): boolean {
  return HANDLE_REGEX.test(input);
}

/** Whether a text holds a number with its country code, or nothing but numbers with 7 to 15 digits. */
function holdsPhoneNumber(input: string): boolean {
  const text = input.normalize("NFKC");
  if (findPhoneNumbersInText(text).length > 0) return true;
  const numbers = text.replace(PHONE_WORDS, ";").trim();
  const parts = numbers.split(/[,;|]/).flatMap((part) => [part, ...part.split("/")]);
  return PHONE_CHARS_REGEX.test(numbers) && parts.some((part) => /^(?:\D*\d){7,15}(?:\D|$)/.test(part));
}

function looksLikeLocalPath(input: string): boolean {
  return (
    input.startsWith("/") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith("~/") ||
    /^[a-zA-Z]:[\\/]/.test(input)
  );
}
