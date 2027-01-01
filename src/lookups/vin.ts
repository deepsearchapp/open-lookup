import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, nowIso, receiptFromHttp, type FetchJsonResult } from "../core/http.js";
import {
  complaintModels,
  isAbout,
  modelsForVin,
  possibleModels,
  uniqueModels,
  type DecodedModel,
  type NhtsaComplaint,
  type NhtsaModel,
} from "../core/nhtsa-models.js";
import { adviceInText, takataAdvice, TAKATA_LIST_READ, TAKATA_LIST_URL } from "../core/recall-advice.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type LookupOptions,
  type LookupResult,
} from "../types.js";

const VIN_TRANSLITERATION: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
  "0": 0, "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8, "9": 9,
};
const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

export interface VinValidation {
  normalized: string;
  lengthOk: boolean;
  charactersOk: boolean;
  checkDigitValid: boolean;
  expectedCheckDigit: string | null;
  actualCheckDigit: string | null;
}

export function validateVin(rawVin: string): VinValidation {
  const normalized = rawVin.trim().replace(/[\s-]/g, "").toUpperCase();
  const lengthOk = normalized.length === 17;
  const charactersOk = /^[A-HJ-NPR-Z0-9]{17}$/.test(normalized);
  if (!lengthOk || !charactersOk) {
    return {
      normalized,
      lengthOk,
      charactersOk,
      checkDigitValid: false,
      expectedCheckDigit: null,
      actualCheckDigit: normalized[8] ?? null,
    };
  }
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const ch = normalized[i]!;
    const val = VIN_TRANSLITERATION[ch];
    if (val === undefined) {
      return {
        normalized,
        lengthOk,
        charactersOk: false,
        checkDigitValid: false,
        expectedCheckDigit: null,
        actualCheckDigit: normalized[8] ?? null,
      };
    }
    sum += val * VIN_WEIGHTS[i]!;
  }
  const remainder = sum % 11;
  const expected = remainder === 10 ? "X" : String(remainder);
  const actual = normalized[8]!;
  return {
    normalized,
    lengthOk: true,
    charactersOk: true,
    checkDigitValid: expected === actual,
    expectedCheckDigit: expected,
    actualCheckDigit: actual,
  };
}

interface NhtsaDecodeResponse {
  Results?: Array<Record<string, string | null>>;
}

interface NhtsaRecallItem {
  NHTSACampaignNumber?: string;
  ReportReceivedDate?: string;
  Component?: string;
  Summary?: string;
  Consequence?: string;
  Remedy?: string;
  Notes?: string;
  Manufacturer?: string;
  Make?: string;
  Model?: string;
  /** NHTSA's two urgent advisories, "Do not drive" and "Park outside". */
  parkIt?: boolean;
  parkOutSide?: boolean;
}

interface NhtsaList<T> {
  /** Recalls spell it "Count", complaints "count". */
  Count?: number;
  count?: number;
  results?: T[];
}

interface NhtsaAnswer<T> {
  name: NhtsaModel;
  res: FetchJsonResult<NhtsaList<T>>;
  items: T[];
  count: number;
}

/** A 2012 Ford Focus has 3,805 complaints: 3.7 MB, and up to 10 seconds. */
const NHTSA_MAX_BYTES = 20_000_000;
const COMPLAINTS_TIMEOUT_MS = 30_000;
/** Some vans have more names than this. Their complaints mostly repeat each other. */
const MAX_NAMES = 8;

export interface VinLookupData {
  vin: string;
  validation: VinValidation;
  vehicle: {
    make: string | null;
    model: string | null;
    modelYear: string | null;
    trim: string | null;
    bodyClass: string | null;
    vehicleType: string | null;
    manufacturer: string | null;
    plantCity: string | null;
    plantState: string | null;
    plantCountry: string | null;
    driveType: string | null;
    fuelTypePrimary: string | null;
    engineCylinders: string | null;
    displacementL: string | null;
    transmissionStyle: string | null;
    errorCode: string | null;
    errorText: string | null;
  } | null;
  /** The model names NHTSA was asked about, as in "C300" for a decoded C-Class. */
  nhtsaModels: string[];
  recallsCount: number | null;
  /**
   * NHTSA advises not to drive at least certain cars of this model and year, in a recall or on its Takata list.
   * Null if it isn't on the list and not all of its recalls could be looked up.
   */
  doNotDrive: boolean | null;
  /** All of them: first the ones with urgent advice, then the newest. */
  recalls: Array<{
    model: string | null;
    campaignNumber: string | null;
    reportDate: string | null;
    component: string | null;
    summary: string | null;
    consequence: string | null;
    remedy: string | null;
    doNotDrive: boolean;
    parkOutside: boolean;
  }>;
  complaintsCount: number | null;
  complaintsSample: Array<{
    odiNumber: number | null;
    filedDate: string | null;
    components: string | null;
    crash: boolean;
    fire: boolean;
    summary: string | null;
  }>;
}

function cleanField(val: string | null | undefined): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.toLowerCase() === "not applicable") return null;
  return trimmed;
}

/** NHTSA writes 6 March 2019 as 06/03/2019 in recalls and as 03/06/2019 in complaints. */
function isoDate(text: string | undefined, order: "day first" | "month first"): string | null {
  const [, first, second, year] = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(text?.trim() ?? "") ?? [];
  if (!year) return cleanField(text);
  return order === "day first" ? `${year}-${second}-${first}` : `${year}-${first}-${second}`;
}

/** NHTSA says "nothing found" with HTTP 400 and an empty list. */
async function askNhtsa<T>(
  path: string,
  query: Record<string, string>,
  options: LookupOptions,
): Promise<Omit<NhtsaAnswer<T>, "name">> {
  const res = await fetchJson<NhtsaList<T>>(`https://api.nhtsa.gov/${path}?${new URLSearchParams(query)}`, {
    ...options,
    maxBytes: NHTSA_MAX_BYTES,
  });
  const items = res.status === 404 ? [] : res.data?.results;
  if (!Array.isArray(items) || !(res.ok || res.status === 400 || res.status === 404)) {
    throw new Error(res.ok ? "unreadable answer" : `HTTP ${res.status}`);
  }
  return { res, items, count: res.data?.Count ?? res.data?.count ?? items.length };
}

/** Asks for the recalls or complaints under each name. Without every answer, a total would be too low. */
async function askForModels<T>(
  source: "nhtsa-recalls" | "nhtsa-complaints",
  names: NhtsaModel[],
  modelYear: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<{ answers: NhtsaAnswer<T>[]; complete: boolean }> {
  const path = source === "nhtsa-recalls" ? "recalls/recallsByVehicle" : "complaints/complaintsByVehicle";
  collector.recordQuery(source);
  const settled = await Promise.allSettled(
    names.map(async (name) => ({ name, ...(await askNhtsa<T>(path, { ...name, modelYear }, options)) })),
  );
  const errors = settled.flatMap((result) => (result.status === "rejected" ? [errorMessage(result.reason)] : []));
  if (errors.length > 0) collector.recordFailure(source, [...new Set(errors)].join(", "));
  else collector.recordSuccess(source);
  return {
    answers: settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])),
    complete: errors.length === 0,
  };
}

/** What NHTSA counted, less what it sent twice or under another model's name. */
function total(answers: NhtsaAnswer<unknown>[], kept: unknown[]): number {
  return answers.reduce((sum, { count, items }) => sum + count - items.length, kept.length);
}

/** The first item with each id. */
function uniqueBy<T>(items: T[], id: (item: T) => unknown): T[] {
  const seen = new Set<unknown>();
  return items.filter((item) => {
    const key = id(item) ?? item;
    return !seen.has(key) && seen.add(key);
  });
}

/** The recalls and complaints of a decoded vehicle, under every name NHTSA files it by. */
async function lookupSafetyRecords(
  vin: string,
  vehicle: NhtsaModel & { modelYear: string },
  decoded: DecodedModel,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<{
  models: NhtsaModel[];
  recalls: { count: number | null; items: NhtsaRecallItem[] };
  complaints: { count: number | null; items: NhtsaComplaint[] };
  evidenceIds: string[];
  warnings: string[];
}> {
  const { make, model, modelYear } = vehicle;
  const names: NhtsaModel[] = [{ make, model }];
  // Ram left Dodge in 2009, and NHTSA files trucks of the years around it under either make.
  const ramSize = /^ram$/i.test(model) ? decoded.Series?.match(/\b\d{4}\b/)?.[0] : undefined;
  if (ramSize) names.push({ make: "RAM", model: ramSize });

  let listed: ReturnType<typeof possibleModels> = [];
  let listAnswered = false;
  collector.recordQuery("nhtsa-models");
  try {
    // NHTSA stops after 10 names unless asked for more.
    const query = { modelYear, make, issueType: "c", max: "1000" };
    const { items } = await askNhtsa<{ model?: string }>("products/vehicle/models", query, options);
    listed = possibleModels(items.flatMap((item) => (item.model ? [{ make, model: item.model }] : [])), decoded);
    listAnswered = true;
    collector.recordSuccess("nhtsa-models");
  } catch (err) {
    collector.recordFailure("nhtsa-models", errorMessage(err));
  }

  const asked = uniqueModels([...names, ...listed]).slice(0, MAX_NAMES);
  const complaints = await askForModels<NhtsaComplaint>("nhtsa-complaints", asked, modelYear, collector, {
    ...options,
    timeoutMs: options.timeoutMs ?? COMPLAINTS_TIMEOUT_MS,
  });
  const filed = uniqueBy(complaints.answers.flatMap(({ items }) => items), ({ odiNumber }) => odiNumber);
  const fitting = possibleModels(filed.flatMap(complaintModels), decoded).filter(({ fits }) => fits);

  // A recall is worth showing even if few owners use its name. A count should only cover the usual names.
  const own = [...modelsForVin(filed, vin, 0.05), ...fitting];
  const usual = modelsForVin(filed, vin, 0.2);
  const counted = usual.length > 0 ? usual : fitting;
  const ownComplaints = counted.length > 0 ? filed.filter((complaint) => isAbout(complaint, counted)) : filed;

  const sure = [...own, ...listed.filter(({ fits }) => fits)];
  const models = uniqueModels([...own, ...names, ...(sure.length > 0 ? sure : listed)]).slice(0, MAX_NAMES);
  // NHTSA files some recalls under MERCEDES-BENZ and others under MERCEDES BENZ.
  const spellings = make.includes("-") ? [make, make.replace(/-/g, " ")] : [];
  const recallNames = models.flatMap((name) => [name, ...spellings.map((spelling) => ({ ...name, make: spelling }))]);
  const recalls = await askForModels<NhtsaRecallItem>("nhtsa-recalls", uniqueModels(recallNames), modelYear, collector, options);
  const campaigns = uniqueBy(recalls.answers.flatMap(({ items }) => items), (item) => item.NHTSACampaignNumber);

  const cite = <T>(source: string, answers: NhtsaAnswer<T>[], what: string, others?: (items: T[]) => number): string[] => {
    const found = answers.filter(({ count }) => count > 0);
    return (found.length > 0 ? found : answers).map(({ name, res, count, items }) => {
      const other = others?.(items);
      const note = other ? ` (${other} of them name another model)` : "";
      const excerpt = `${count} ${what} filed under ${name.make} ${name.model} ${modelYear}${note}`;
      return collector.add(receiptFromHttp(source, res, "official", excerpt));
    });
  };
  // Nothing under a name that NHTSA does not use for the vehicle says nothing about the vehicle.
  const known = own.length > 0 || (listed.length > 0 && filed.length === 0);
  const count = (complete: boolean, found: number): number | null =>
    listAnswered && complete && (found > 0 || known) ? found : null;

  return {
    models,
    recalls: { count: count(recalls.complete, total(recalls.answers, campaigns)), items: campaigns },
    complaints: { count: count(complaints.complete, total(complaints.answers, ownComplaints)), items: ownComplaints },
    evidenceIds: [
      ...cite("nhtsa-recalls", recalls.answers, "recall campaign(s)"),
      ...cite("nhtsa-complaints", complaints.answers, "NHTSA consumer complaint(s)", (items) =>
        counted.length > 0 ? items.filter((complaint) => !isAbout(complaint, counted)).length : 0,
      ),
    ],
    warnings:
      listAnswered && !known
        ? [`This lookup could not tell which name NHTSA files the ${modelYear} ${make} ${model} under, so there may be recalls or complaints that are not shown.`]
        : [],
  };
}

export async function lookupVin(
  rawVin: string,
  options: LookupOptions = {},
): Promise<LookupResult<VinLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  const validation = validateVin(rawVin);
  const warnings: string[] = [];
  const unknowns: string[] = [
    "NHTSA vPIC, recalls, and complaints do not include title status, salvage/total-loss branding, accident history, odometer readings, or theft records.",
    "Zero NHTSA recalls or complaints does not prove a clean vehicle history, and recall queries are matched by Make/Model/ModelYear rather than individual repair completion.",
  ];

  collector.recordQuery("iso-3779-local");
  collector.recordSuccess("iso-3779-local");
  const localEvId = collector.add({
    source: "iso-3779-local",
    url: "local://iso-3779-check-digit",
    fetchedAt: nowIso(),
    method: "local",
    confidence: "official",
    excerpt: validation.lengthOk && validation.charactersOk
      ? `ISO 3779 check digit ${validation.checkDigitValid ? "valid" : `mismatch (got ${validation.actualCheckDigit}, expected ${validation.expectedCheckDigit})`}`
      : "Invalid VIN length or forbidden characters (I, O, Q are excluded from VINs).",
  });

  if (!validation.lengthOk || !validation.charactersOk) {
    warnings.push("A valid VIN must be exactly 17 alphanumeric characters excluding I, O, and Q.");
    return capEvidence({
      schemaVersion: SCHEMA_VERSION,
      kind: "vin",
      query: rawVin,
      normalizedQuery: validation.normalized,
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "error",
      summary: `Invalid VIN format "${validation.normalized}" (must be 17 characters excluding I, O, Q).`,
      candidates: [],
      data: {
        vin: validation.normalized,
        validation,
        vehicle: null,
        nhtsaModels: [],
        recallsCount: null,
        doNotDrive: null,
        recalls: [],
        complaintsCount: null,
        complaintsSample: [],
      },
      warnings,
      unknowns,
      evidence: collector.list(),
      meta: collector.meta(startedAt),
    }, options.maxEvidence);
  }

  if (!validation.checkDigitValid) {
    warnings.push(
      `Check digit mismatch (position 9 is '${validation.actualCheckDigit}', ISO 3779 expected '${validation.expectedCheckDigit}'). Non-North-American VINs may omit the check digit.`,
    );
  }

  let vehicle: VinLookupData["vehicle"] = null;
  let decoded: Record<string, string | null> = {};
  let vpicEvId: string | null = null;
  const decodeUrl = `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(validation.normalized)}?format=json`;
  collector.recordQuery("nhtsa-vpic");
  try {
    const res = await fetchJson<NhtsaDecodeResponse>(decodeUrl, options);
    const row = res.data?.Results?.[0];
    if (res.ok && row) {
      collector.recordSuccess("nhtsa-vpic");
      decoded = row;
      vehicle = {
        make: cleanField(row.Make),
        model: cleanField(row.Model),
        modelYear: cleanField(row.ModelYear),
        trim: cleanField(row.Trim),
        bodyClass: cleanField(row.BodyClass),
        vehicleType: cleanField(row.VehicleType),
        manufacturer: cleanField(row.Manufacturer),
        plantCity: cleanField(row.PlantCity),
        plantState: cleanField(row.PlantState),
        plantCountry: cleanField(row.PlantCountry),
        driveType: cleanField(row.DriveType),
        fuelTypePrimary: cleanField(row.FuelTypePrimary),
        engineCylinders: cleanField(row.EngineCylinders),
        displacementL: cleanField(row.DisplacementL),
        transmissionStyle: cleanField(row.TransmissionStyle),
        errorCode: cleanField(row.ErrorCode),
        errorText: cleanField(row.ErrorText),
      };
      const title = [vehicle.modelYear, vehicle.make, vehicle.model, vehicle.trim].filter(Boolean).join(" ") || validation.normalized;
      vpicEvId = collector.add(receiptFromHttp("nhtsa-vpic", res, "official", `Decoded: ${title}`));
      if (vehicle.errorCode && vehicle.errorCode !== "0" && vehicle.errorText) {
        warnings.push(`NHTSA vPIC note: ${vehicle.errorText}`);
      }
    } else {
      collector.recordFailure("nhtsa-vpic", `HTTP ${res.status}`);
    }
  } catch (err) {
    collector.recordFailure("nhtsa-vpic", errorMessage(err));
  }

  const { make, modelYear } = vehicle ?? {};
  // NHTSA files the recalls of an automatic BMW 525iA under 525i.
  const model = vehicle?.model?.replace(/^(\d{3}i)A$/, "$1");
  const records =
    make && model && modelYear
      ? await lookupSafetyRecords(validation.normalized, { make, model, modelYear }, { ...decoded, Model: model }, collector, options)
      : null;
  const recallsCount = records?.recalls.count ?? null;
  const complaintsCount = records?.complaints.count ?? null;
  const nhtsaModels = records?.models.map((name) => name.model) ?? [];
  const advised = (records?.recalls.items ?? [])
    .map((item) => {
      const text = adviceInText([item.Summary, item.Consequence, item.Remedy, item.Notes]);
      return {
        recall: {
          model: cleanField(item.Model),
          campaignNumber: cleanField(item.NHTSACampaignNumber),
          reportDate: isoDate(item.ReportReceivedDate, "day first"),
          component: cleanField(item.Component),
          summary: cleanField(item.Summary),
          consequence: cleanField(item.Consequence),
          remedy: cleanField(item.Remedy),
          doNotDrive: item.parkIt === true || text.doNotDrive !== null,
          parkOutside: item.parkOutSide === true || text.parkOutside !== null,
        },
        // Without NHTSA's flag the advice can depend on a condition, so the warning repeats it in full.
        quote: item.parkIt || item.parkOutSide ? null : (text.doNotDrive ?? text.parkOutside),
      };
    })
    .sort(
      ({ recall: a }, { recall: b }) =>
        Number(b.doNotDrive || b.parkOutside) - Number(a.doNotDrive || a.parkOutside) ||
        (b.reportDate ?? "").localeCompare(a.reportDate ?? ""),
    );
  const recalls = advised.map(({ recall }) => recall);
  const doNotDrive = recalls.filter((recall) => recall.doNotDrive).length;
  // Most recalls of the cars on the list say so themselves.
  const said = recalls.some((recall) => recall.doNotDrive && /air bag/i.test(recall.component ?? ""));
  const listed = make && model && modelYear && !said ? takataAdvice(make, model, modelYear) : null;
  const parkOutside = recalls.filter((recall) => recall.parkOutside).length;
  const advice = [
    listed ? `on NHTSA's "Do not drive" list for Takata air bags` : null,
    doNotDrive > 0 ? `${doNotDrive} with the advice "Do not drive"` : null,
    parkOutside > 0 ? `${parkOutside} with the advice "Park outside"` : null,
  ].filter(Boolean);
  const check = "Check at https://www.nhtsa.gov/recalls whether this VIN still needs the repair.";
  const flagged = (kind: "doNotDrive" | "parkOutside"): string =>
    advised.flatMap(({ recall, quote }) => (recall[kind] && !quote ? [recall.campaignNumber] : [])).join(", ");
  if (listed) {
    warnings.push(
      `NHTSA advises owners not to drive ${listed === "all" ? "this model" : "certain cars of this model"} until the Takata air bag is repaired: ${TAKATA_LIST_URL}. ${check}`,
    );
  }
  if (flagged("doNotDrive")) {
    warnings.push(`NHTSA advises owners not to drive this model until it is repaired: recall ${flagged("doNotDrive")}. ${check}`);
  }
  if (flagged("parkOutside")) {
    warnings.push(
      `NHTSA advises owners to park this model outside and away from buildings until it is repaired, because it can catch fire: recall ${flagged("parkOutside")}. ${check}`,
    );
  }
  warnings.push(...advised.flatMap(({ recall, quote }) => (quote ? [`Recall ${recall.campaignNumber} says: "${quote}" ${check}`] : [])));
  if (vehicle && !records) {
    const missing = [make ? null : "make", model ? null : "model", modelYear ? null : "model year"].filter(Boolean).join(" and ");
    warnings.push(
      `NHTSA's VIN decoder does not give the ${missing} of this vehicle, so recalls and complaints were not looked up. To see its open recalls, enter the VIN at https://www.nhtsa.gov/recalls.`,
    );
  }
  if (records) {
    warnings.push(...records.warnings);
    unknowns.push(
      `NHTSA files recalls and complaints by model and year, not by VIN. These come from: ${nhtsaModels.join(", ")}. To see which recalls are still open on this vehicle, enter its VIN at https://www.nhtsa.gov/recalls.`,
    );
  }

  const listEvId = listed
    ? collector.add({
        source: "nhtsa-takata-list",
        url: TAKATA_LIST_URL,
        fetchedAt: `${TAKATA_LIST_READ}T00:00:00.000Z`,
        method: "local",
        confidence: "official",
        excerpt: `Critical Do Not Drive Warning for ${listed === "certain" ? "certain cars of the" : "the"} ${modelYear} ${make} ${model}, in the copy of the list that comes with open-lookup`,
      })
    : null;
  const label = vehicle
    ? [vehicle.modelYear, vehicle.make, vehicle.model, vehicle.trim].filter(Boolean).join(" ") || validation.normalized
    : validation.normalized;

  const candidates: CandidateIdentity[] = vehicle && (vehicle.make || vehicle.model || vehicle.modelYear)
    ? [
        {
          id: `vin:${validation.normalized}`,
          label,
          kind: "vehicle",
          confidence: validation.checkDigitValid ? 0.96 : 0.72,
          summary: [
            vehicle.bodyClass,
            vehicle.fuelTypePrimary,
            vehicle.driveType,
            recallsCount !== null ? `${recallsCount} NHTSA recall(s)` : null,
            complaintsCount !== null ? `${complaintsCount} complaint(s)` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          identifiers: {
            vin: validation.normalized,
            year: vehicle.modelYear,
            make: vehicle.make,
            model: vehicle.model,
            manufacturer: vehicle.manufacturer,
            checkDigitValid: validation.checkDigitValid,
          },
          signals: [
            validation.checkDigitValid ? "ISO 3779 check digit passed" : "Check digit mismatch",
            ...(vehicle.plantCountry ? [`Manufactured in ${[vehicle.plantCity, vehicle.plantState, vehicle.plantCountry].filter(Boolean).join(", ")}`] : []),
            ...(recallsCount !== null ? [`${recallsCount} recall campaign(s) on Make/Model/Year`] : []),
            ...advice.map((text) => `Recalls: ${text}`),
          ],
          evidenceIds: [localEvId, ...(vpicEvId ? [vpicEvId] : []), ...(listEvId ? [listEvId] : []), ...(records?.evidenceIds ?? [])],
          url: decodeUrl,
        },
      ]
    : [];

  const notChecked = collector.notChecked(["nhtsa-vpic"]);
  const status = candidates.length > 0 ? "ok" : notChecked ? "partial" : "not_found";
  const summary =
    candidates.length > 0
      ? `${label} (VIN ${validation.normalized}) — ${[`${recallsCount ?? "?"} NHTSA recall(s)`, ...advice, `${complaintsCount ?? "?"} complaint(s)`].join(", ")}.`
      : notChecked
        ? `VIN ${validation.normalized} passed format checks, but the vehicle is unknown.${notChecked}`
        : `VIN ${validation.normalized} passed format checks, but NHTSA vPIC returned no decoded make/model.`;

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "vin",
    query: rawVin,
    normalizedQuery: validation.normalized,
    retrievedAt: nowIso(),
    mode: "free-public",
    status,
    summary,
    candidates,
    data: {
      vin: validation.normalized,
      validation,
      vehicle,
      nhtsaModels,
      recallsCount,
      doNotDrive: listed !== null || doNotDrive > 0 || (recallsCount === null ? null : false),
      recalls,
      complaintsCount,
      complaintsSample: (records?.complaints.items ?? []).slice(0, 5).map((item) => ({
        odiNumber: item.odiNumber ?? null,
        filedDate: isoDate(item.dateComplaintFiled, "month first"),
        components: cleanField(item.components),
        crash: Boolean(item.crash),
        fire: Boolean(item.fire),
        summary: cleanField(item.summary)?.slice(0, 280) ?? null,
      })),
    },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint({
      reason: "For full vehicle history synthesis, market value context, and sourced web records, escalate to DeepSearch.",
      command: `open-lookup vin ${validation.normalized} --deep`,
    }),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}
