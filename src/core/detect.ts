import { existsSync } from "node:fs";
import type { LookupKind } from "../types.js";

export interface DetectionResult {
  kind: LookupKind;
  normalized: string;
  confidence: number;
  reason: string;
}

const VIN_REGEX = /^[A-HJ-NPR-Z0-9]{17}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;
const IMAGE_EXT_REGEX = /\.(?:jpe?g|png|webp|tiff?|heic|heif|avif|gif)$/i;
const HANDLE_REGEX = /^@[a-z0-9][a-z0-9._-]{0,38}$/i;
const PHONE_CHARS_REGEX = /^\+?[\d\s().-]{7,20}$/;
const STREET_HINT_REGEX =
  /\b(?:\d{1,6}\s+\S+.*?\b(?:st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|way|ct|court|pl|place|pkwy|parkway|cir|circle|ter|terrace|hwy|highway|suite|ste)\b)/i;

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

  // 2. Remote image URL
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

  // 3. Email address
  if (EMAIL_REGEX.test(trimmed)) {
    return {
      kind: "email",
      normalized: trimmed.toLowerCase(),
      confidence: 0.99,
      reason: "Input matches an email address.",
    };
  }

  // 4. Explicit @handle
  if (HANDLE_REGEX.test(trimmed)) {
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

  // 6. Phone number (must have 7-15 digits and no letters)
  const digitCount = (trimmed.match(/\d/g) ?? []).length;
  if (PHONE_CHARS_REGEX.test(trimmed) && digitCount >= 7 && digitCount <= 15 && !/[a-z]/i.test(trimmed)) {
    return {
      kind: "phone",
      normalized: trimmed,
      confidence: 0.93,
      reason: "Input contains a phone number pattern.",
    };
  }

  // 7. Bare domain name
  const cleanedDomain = trimmed.toLowerCase().replace(/^www\./, "").replace(/\/.*$/, "");
  if (!trimmed.includes(" ") && DOMAIN_REGEX.test(cleanedDomain)) {
    return {
      kind: "domain",
      normalized: cleanedDomain,
      confidence: 0.94,
      reason: "Input matches a DNS domain name.",
    };
  }

  // 8. Street address heuristic
  if (STREET_HINT_REGEX.test(trimmed)) {
    return {
      kind: "address",
      normalized: trimmed,
      confidence: 0.85,
      reason: "Input matches a street number and thoroughfare pattern.",
    };
  }

  // 9. Single token without spaces with handle chars -> handle vs company
  if (!trimmed.includes(" ") && /^[a-z0-9][a-z0-9._-]{1,38}$/i.test(trimmed) && /[._-\d]/.test(trimmed)) {
    return {
      kind: "handle",
      normalized: trimmed,
      confidence: 0.72,
      reason: "Single identifier token with username punctuation/digits.",
    };
  }

  // 10. Default to company lookup
  return {
    kind: "company",
    normalized: trimmed,
    confidence: 0.65,
    reason: "Defaulting multi-word or organization name to company registry lookup.",
  };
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
