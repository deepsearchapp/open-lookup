import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";
import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { nowIso } from "../core/http.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type LookupResult,
  type PhoneLookupOptions,
} from "../types.js";

export interface PhoneLookupData {
  valid: boolean;
  possible: boolean;
  e164: string | null;
  international: string | null;
  national: string | null;
  rfc3966: string | null;
  country: string | null;
  countryCallingCode: string | null;
  nationalNumber: string | null;
  numberType: string | null;
  isTollFree: boolean;
  isVoip: boolean;
  isPremiumRate: boolean;
  isFictitiousNanpa: boolean;
  networkCallsMade: 0;
}

export async function lookupPhone(
  rawPhone: string,
  options: PhoneLookupOptions = {},
): Promise<LookupResult<PhoneLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  const trimmed = rawPhone.trim();
  const defaultCountry = options.defaultCountry?.trim().toUpperCase() as CountryCode | undefined;

  collector.recordQuery("libphonenumber-local");
  const parsed = parsePhoneNumberFromString(trimmed, defaultCountry);
  collector.recordSuccess("libphonenumber-local");

  const warnings: string[] = [];
  const unknowns: string[] = [
    "Offline numbering-plan metadata cannot identify the current subscriber, active carrier after number porting, or live spam/reputation reports.",
    "Valid number format does not prove the line is currently active or assigned.",
  ];

  if (!parsed) {
    const evId = collector.add({
      source: "libphonenumber-local",
      url: "local://libphonenumber-js/max",
      fetchedAt: nowIso(),
      method: "local",
      confidence: "official",
      excerpt: "Could not parse input as a phone number.",
    });

    if (!trimmed.startsWith("+") && !defaultCountry) {
      warnings.push("No '+' country prefix or --country code provided; pass e.g. --country US or include +1.");
    }

    return capEvidence({
      schemaVersion: SCHEMA_VERSION,
      kind: "phone",
      query: rawPhone,
      normalizedQuery: trimmed,
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "not_found",
      summary: `Could not parse "${trimmed}" as a valid phone number${defaultCountry ? ` (default country ${defaultCountry})` : ""}.`,
      candidates: [],
      data: {
        valid: false,
        possible: false,
        e164: null,
        international: null,
        national: null,
        rfc3966: null,
        country: defaultCountry ?? null,
        countryCallingCode: null,
        nationalNumber: null,
        numberType: null,
        isTollFree: false,
        isVoip: false,
        isPremiumRate: false,
        isFictitiousNanpa: false,
        networkCallsMade: 0,
      },
      warnings,
      unknowns,
      evidence: collector.list(),
      escalation: buildEscalationHint({
        reason: "For carrier intelligence, spam signals, and public profile matches tied to a phone number, escalate to DeepSearch.",
        command: `open-lookup phone "${trimmed}" --deep`,
      }),
      meta: collector.meta(startedAt),
    }, options.maxEvidence);
  }

  const valid = parsed.isValid();
  const possible = parsed.isPossible();
  const numberType = parsed.getType() ?? null;
  const e164 = parsed.format("E.164");
  const international = parsed.formatInternational();
  const national = parsed.formatNational();
  const rfc3966 = parsed.getURI();
  const country = parsed.country ?? null;
  const nationalNumber = parsed.nationalNumber;

  // NANPA reserves 555-0100 through 555-0199 for fictional use even though libphonenumber treats them as valid.
  const isFictitiousNanpa =
    parsed.countryCallingCode === "1" &&
    nationalNumber.length === 10 &&
    nationalNumber.slice(3, 6) === "555" &&
    Number(nationalNumber.slice(6)) >= 100 &&
    Number(nationalNumber.slice(6)) <= 199;

  if (isFictitiousNanpa) {
    warnings.push("Number falls in the NANPA 555-0100..555-0199 range reserved for fictional/example use.");
  }
  if (!valid && possible) {
    warnings.push("Number length is possible for its region, but it does not match an assigned numbering-plan prefix.");
  }

  const isTollFree = numberType === "TOLL_FREE";
  const isVoip = numberType === "VOIP";
  const isPremiumRate = numberType === "PREMIUM_RATE";

  const evId = collector.add({
    source: "libphonenumber-local",
    url: "local://libphonenumber-js/max",
    fetchedAt: nowIso(),
    method: "local",
    confidence: "official",
    excerpt: `${e164} (${country ?? "unknown region"}, type=${numberType ?? "UNKNOWN"}, valid=${valid})`,
  });

  const signals: string[] = [];
  if (valid) signals.push("Valid numbering-plan prefix");
  if (country) signals.push(`Country ${country} (+${parsed.countryCallingCode})`);
  if (numberType) signals.push(`Type: ${numberType}`);
  if (isFictitiousNanpa) signals.push("Reserved NANPA fictional 555-01XX range");

  const candidate: CandidateIdentity = {
    id: `phone:${e164}`,
    label: international,
    kind: "phone",
    confidence: valid && !isFictitiousNanpa ? 0.95 : 0.6,
    summary: `${valid ? "Valid" : "Invalid"} ${numberType ?? "unknown-type"} number in ${country ?? "unknown region"} (${e164}).`,
    identifiers: {
      e164,
      country,
      countryCallingCode: `+${parsed.countryCallingCode}`,
      nationalNumber,
      numberType,
      valid,
      fictitiousNanpa: isFictitiousNanpa,
    },
    signals,
    evidenceIds: [evId],
  };

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "phone",
    query: rawPhone,
    normalizedQuery: e164,
    retrievedAt: nowIso(),
    mode: "free-public",
    status: valid ? "ok" : "partial",
    summary: `${international} — ${valid ? "valid" : "not valid"} ${numberType ?? "phone"} (${country ?? "unknown country"}, 100% local check, 0 network calls).`,
    candidates: [candidate],
    data: {
      valid,
      possible,
      e164,
      international,
      national,
      rfc3966,
      country,
      countryCallingCode: parsed.countryCallingCode,
      nationalNumber,
      numberType,
      isTollFree,
      isVoip,
      isPremiumRate,
      isFictitiousNanpa,
      networkCallsMade: 0,
    },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint({
      reason: "Public numbering plans do not reveal line owner, ported carrier, or public profiles.",
      command: `open-lookup phone "${e164}" --deep`,
    }),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}
