import {
  isSupportedCountry,
  parsePhoneNumberFromString,
  validatePhoneNumberLength,
  type CountryCode,
  type PhoneNumber,
} from "libphonenumber-js/max";
import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { nowIso } from "../core/http.js";
import { SCHEMA_VERSION, type LookupResult, type PhoneLookupOptions } from "../types.js";

export interface PhoneLookupData {
  valid: boolean;
  possible: boolean;
  e164: string | null;
  international: string | null;
  national: string | null;
  rfc3966: string | null;
  extension: string | null;
  country: string | null;
  countryCallingCode: string | null;
  nationalNumber: string | null;
  numberType: string | null;
  isTollFree: boolean;
  /** Whether the number is in a range set aside for VoIP. Numbers in other ranges can be VoIP lines too. */
  isVoip: boolean;
  isPremiumRate: boolean;
  isFictitiousNanpa: boolean;
  /** The regulator that keeps this number for films and books, so that it belongs to nobody. */
  reservedForFictionBy: string | null;
  networkCallsMade: 0;
}

/** Country codes that people type but ISO doesn't have. */
const COUNTRY_ALIASES: Record<string, string> = { UK: "GB", USA: "US" };

/** What stands between two numbers, from the clearest to the least clear. A plus sign always starts a number. */
const SEPARATORS = [/[;|\n]/, /(?=\+)/, /,/, /\p{L}+/u, /\s\/\s/, /\//, /\s[-–]\s/];

/** The digits on a phone's keys for the letters A to Z. */
const KEYPAD = "22233344455566677778889999";

/**
 * National numbers that regulators keep for films and books, by calling code:
 * https://www.ofcom.org.uk/phones-and-broadband/phone-numbers/numbers-for-drama
 * https://www.bundesnetzagentur.de/DE/Fachthemen/Telekommunikation/Nummerierung/DramaNumbers/artikel.html
 * https://www.arcep.fr/uploads/tx_gsavis/22-1583.pdf
 * https://www.acma.gov.au/phone-numbers-use-tv-shows-films-and-creative-works
 */
const FICTION_NUMBERS: Record<string, [regulator: string, numbers: RegExp]> = {
  "1": ["NANPA", /^\d{3}55501\d\d$/],
  "33": ["Arcep", /^(?:19900|26191|35301|46571|53649|63998)\d{4}$/],
  "44": [
    "Ofcom",
    /^(?:11[3-8]4960|1[2-6]14960|1632960|1914980|2079460|2896496|2920180|3069990|7700900|8081570|9098790)\d{3}$/,
  ],
  "49": [
    "Bundesnetzagentur",
    /^(?:(?:3023125|6990009|4066969|2214710|8999998)\d{3}|(?:17139200|176040690)\d\d|15228817386|15228895456|15254599371|1729925904|1729968532|1729973185|1729973186|1729980752|1749091317|1749464308)$/,
  ],
  "61": [
    "ACMA",
    /^(?:[2378](?:5550|7010)\d{4}|1800160401|1[38]00975(?:70[7-9]|71[01])|49157(?:0006|0156|0157|0158|0159|0110|0313|0737|1266|1491|1804|2549|2665|2983|3770|3087|4118|4632|5254|5789|6398|6801|7426|7644|8957|8148|8888|9212|9760|9455))$/,
  ],
};

interface NumberRead {
  text: string;
  number: PhoneNumber | undefined;
}

function readNumber(text: string, country?: CountryCode): PhoneNumber | undefined {
  const number = parsePhoneNumberFromString(text, country);
  if (number?.isValid()) return number;
  const abroad = text.replace(/^\D*00[\s.-]*(?=[1-9])/, "+");
  // Mexico dropped the 1 between +52 and a mobile number in 2019, but many texts still have it.
  const international = parsePhoneNumberFromString(abroad.replace(/^(\D*\+\s*52\D*)1(?=(?:\D*\d){10}\D*$)/, "$1"), country);
  if (international?.isValid()) return international;
  // Letters stand for digits in numbers such as 1-800-FLOWERS, but not beside a landline or mobile number.
  const [, before = "", dialled = ""] = text.match(/^(\D*)(.*)$/s) ?? [];
  const digits = dialled.replace(/[a-z]/gi, (letter) => KEYPAD[letter.toUpperCase().charCodeAt(0) - 65]!);
  const vanity = parsePhoneNumberFromString(before + digits, country);
  if (vanity?.isValid() && !["FIXED_LINE", "MOBILE"].includes(vanity.getType() ?? "")) return vanity;
  return number ?? international;
}

/** Reads every number in a text that may hold several. */
function readNumbers(text: string, country?: CountryCode, separators = SEPARATORS): NumberRead[] {
  const number = readNumber(text, country);
  const [separator, ...others] = separators;
  // The parser can take a second number for a long extension.
  if (!separator || (number?.isValid() && (number.ext ?? "").length < 7)) return [{ text, number }];
  const found: NumberRead[] = [];
  for (const part of text.split(separator).filter((part) => /\d/.test(part))) {
    found.push(...readNumbers(part.trim(), country ?? found[0]?.number?.country, others));
  }
  return found;
}

/** Whether a number leaves out the area code that the first one has, as in "030 22770, 22771". */
function lacksAreaCode({ text, number }: NumberRead, first: NumberRead): boolean {
  const start = (value: string) => value.match(/[+\d]/)?.[0] ?? "";
  return /[+0]/.test(start(first.text)) && /[1-9]/.test(start(text)) && Boolean(number?.formatNational().startsWith("0"));
}

/** Whether digits are an emergency or service number, such as 112 or 116117, that a country code must not be added to. */
function isServiceNumber({ text, number }: NumberRead): boolean {
  return !text.includes("+") && Boolean(number && number.nationalNumber.length <= 6 && !number.isValid());
}

function factsOf(number: PhoneNumber): PhoneLookupData {
  const numberType = number.getType() ?? null;
  const [regulator = null, reserved] = FICTION_NUMBERS[number.countryCallingCode] ?? [];
  const reservedForFictionBy = reserved?.test(number.nationalNumber) ? regulator : null;
  return {
    valid: number.isValid(),
    possible: number.isPossible(),
    e164: number.format("E.164"),
    international: number.formatInternational(),
    national: number.formatNational(),
    rfc3966: number.getURI(),
    extension: number.ext ?? null,
    country: number.country ?? null,
    countryCallingCode: number.countryCallingCode,
    nationalNumber: number.nationalNumber,
    numberType,
    isTollFree: numberType === "TOLL_FREE",
    isVoip: numberType === "VOIP",
    isPremiumRate: numberType === "PREMIUM_RATE",
    isFictitiousNanpa: reservedForFictionBy === "NANPA",
    reservedForFictionBy,
    networkCallsMade: 0,
  };
}

/** Why digits don't make a phone number, for the end of a sentence. */
function lengthProblem(number: PhoneNumber): string {
  if (number.nationalNumber.length <= 6) {
    return "it is too short. Emergency and service numbers, such as 112, work only inside a country and cannot be checked here";
  }
  const problem = validatePhoneNumberLength(number.number);
  if (problem === "TOO_SHORT") return `it has too few digits for a +${number.countryCallingCode} number, so the area code may be missing`;
  return `it has ${problem === "TOO_LONG" ? "too many" : "the wrong number of"} digits for a +${number.countryCallingCode} number`;
}

export async function lookupPhone(
  rawPhone: string,
  options: PhoneLookupOptions = {},
): Promise<LookupResult<PhoneLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  // East Asian texts often have wide digits and plus signs.
  const trimmed = rawPhone.normalize("NFKC").trim();
  const typedCountry = options.defaultCountry?.trim() || undefined;
  const upperCountry = typedCountry?.toUpperCase();
  const countryCode = upperCountry && (COUNTRY_ALIASES[upperCountry] ?? upperCountry);
  const country = countryCode && isSupportedCountry(countryCode) ? countryCode : undefined;
  const hasUnknownCountry = countryCode !== country;

  collector.recordQuery("libphonenumber-local");
  const read = readNumbers(trimmed, country);
  collector.recordSuccess("libphonenumber-local");
  const complete = read.filter((entry) => entry.number?.isPossible() && !isServiceNumber(entry) && !lacksAreaCode(entry, read[0]!));
  const numbers = [...new Map(complete.map(({ number }) => [number!.getURI(), factsOf(number!)])).values()];
  const main = numbers.find(({ valid }) => valid) ?? numbers[0];
  const isAllValid = numbers.every(({ valid }) => valid) && complete.length === read.length;

  const warnings: string[] = [];
  const unknowns: string[] = [
    "Offline numbering-plan metadata cannot identify the current subscriber, active carrier after number porting, or live spam/reputation reports.",
    "Valid number format does not prove the line is currently active or assigned.",
  ];
  const countryProblem = `"${typedCountry}" is not a country code. Pass a two-letter code such as US, GB or DE.`;
  if (hasUnknownCountry && main) {
    warnings.push(countryProblem);
  } else if (!main && !trimmed.startsWith("+") && !countryCode) {
    warnings.push("No '+' prefix and no country. Write the number with its prefix, such as +1, or name the country (--country US, or defaultCountry in MCP and the library).");
  }
  if (numbers.length > 1) {
    warnings.push(`The text holds ${numbers.length} numbers. The data describes ${main!.international}; the candidates list all of them.`);
  }
  for (const { text, number } of numbers.length > 0 ? read.filter((entry) => !complete.includes(entry)) : []) {
    const problem = number && (!number.isPossible() || number.nationalNumber.length <= 6) ? `: ${lengthProblem(number)}` : "";
    warnings.push(`Could not read "${text}" as a complete number${problem}.`);
  }
  if (numbers.some(({ isFictitiousNanpa }) => isFictitiousNanpa)) {
    warnings.push("Number falls in the NANPA 555-0100..555-0199 range reserved for fictional/example use.");
  }
  for (const { international, reservedForFictionBy } of numbers) {
    if (reservedForFictionBy && reservedForFictionBy !== "NANPA") {
      warnings.push(`${reservedForFictionBy} keeps ${international} for films and books, so it belongs to nobody.`);
    }
  }
  if (numbers.some(({ valid }) => !valid)) {
    warnings.push("Number length is possible for its region, but it does not match an assigned numbering-plan prefix.");
  }
  if (numbers.some(({ numberType }) => numberType === "FIXED_LINE_OR_MOBILE")) {
    unknowns.push("The number range does not show whether this is a landline, a mobile or a VoIP line.");
  }

  const describe = ({ valid, numberType, country: region }: PhoneLookupData) =>
    `${valid ? "valid" : "not valid"} ${numberType ?? "phone"} (${region ?? "unknown country"}`;
  const incomplete = read.length === 1 ? read[0]!.number : undefined;
  let summary: string;
  if (numbers.length > 1) {
    summary = `${numbers.length} phone numbers (100% local check, 0 network calls): ${numbers.map((facts) => `${facts.international} — ${describe(facts)})`).join("; ")}.`;
  } else if (main) {
    summary = `${main.international} — ${describe(main)}, 100% local check, 0 network calls).`;
  } else if (hasUnknownCountry) {
    summary = countryProblem;
  } else if (incomplete) {
    summary = `"${trimmed}" is not a complete phone number: ${lengthProblem(incomplete)}.`;
  } else {
    summary = `Could not parse "${trimmed}" as a valid phone number${country ? ` (default country ${country})` : ""}.`;
  }

  const candidates = numbers.map((facts) => {
    const { e164, country: region, countryCallingCode, nationalNumber, numberType, valid, isFictitiousNanpa, reservedForFictionBy } = facts;
    return {
      id: `phone:${e164}${facts.extension ? `;ext=${facts.extension}` : ""}`,
      label: facts.international!,
      kind: "phone" as const,
      confidence: valid && !reservedForFictionBy ? 0.95 : 0.6,
      summary: `${valid ? "Valid" : "Invalid"} ${numberType ?? "unknown-type"} number in ${region ?? "unknown region"} (${e164}).`,
      identifiers: {
        e164,
        country: region,
        countryCallingCode: `+${countryCallingCode}`,
        nationalNumber,
        numberType,
        valid,
        fictitiousNanpa: isFictitiousNanpa,
      },
      signals: [
        ...(valid ? ["Valid numbering-plan prefix"] : []),
        ...(region ? [`Country ${region} (+${countryCallingCode})`] : []),
        ...(numberType ? [`Type: ${numberType}`] : []),
        ...(reservedForFictionBy
          ? [isFictitiousNanpa ? "Reserved NANPA fictional 555-01XX range" : `Kept for films and books by ${reservedForFictionBy}`]
          : []),
      ],
      evidenceIds: [
        collector.add({
          source: "libphonenumber-local",
          url: "local://libphonenumber-js/max",
          fetchedAt: nowIso(),
          method: "local",
          confidence: "official",
          excerpt: `${e164} (${region ?? "unknown region"}, type=${numberType ?? "UNKNOWN"}, valid=${valid})`,
        }),
      ],
    };
  });
  if (candidates.length === 0) {
    collector.add({
      source: "libphonenumber-local",
      url: "local://libphonenumber-js/max",
      fetchedAt: nowIso(),
      method: "local",
      confidence: "official",
      excerpt: "Could not parse input as a phone number.",
    });
  }

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "phone",
    query: rawPhone,
    normalizedQuery: main?.e164 ?? trimmed,
    retrievedAt: nowIso(),
    mode: "free-public",
    status: !main ? (hasUnknownCountry ? "error" : "not_found") : isAllValid ? "ok" : "partial",
    summary,
    candidates,
    data: main ?? { ...NO_NUMBER, country: country ?? null },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint(
      main
        ? {
            reason: "Public numbering plans do not reveal line owner, ported carrier, or public profiles.",
            command: `open-lookup phone "${main.e164}" --deep`,
          }
        : {
            reason: "For carrier intelligence, spam signals, and public profile matches tied to a phone number, escalate to DeepSearch.",
            command: `open-lookup phone "${trimmed}" --deep`,
          },
    ),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}

const NO_NUMBER: PhoneLookupData = {
  valid: false,
  possible: false,
  e164: null,
  international: null,
  national: null,
  rfc3966: null,
  extension: null,
  country: null,
  countryCallingCode: null,
  nationalNumber: null,
  numberType: null,
  isTollFree: false,
  isVoip: false,
  isPremiumRate: false,
  isFictitiousNanpa: false,
  reservedForFictionBy: null,
  networkCallsMade: 0,
};
