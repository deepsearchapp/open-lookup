import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, nowIso, receiptFromHttp } from "../core/http.js";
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
  Manufacturer?: string;
}

interface NhtsaRecallsResponse {
  Count?: number;
  results?: NhtsaRecallItem[];
}

interface NhtsaComplaintsResponse {
  count?: number;
  results?: Array<{
    odiNumber?: number;
    dateComplaintFiled?: string;
    components?: string;
    crash?: boolean;
    fire?: boolean;
    summary?: string;
  }>;
}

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
  recallsCount: number | null;
  recalls: Array<{
    campaignNumber: string | null;
    reportDate: string | null;
    component: string | null;
    summary: string | null;
    remedy: string | null;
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
        recallsCount: null,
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
  let vpicEvId: string | null = null;
  const decodeUrl = `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(validation.normalized)}?format=json`;
  collector.recordQuery("nhtsa-vpic");
  try {
    const res = await fetchJson<NhtsaDecodeResponse>(decodeUrl, options);
    const row = res.data?.Results?.[0];
    if (res.ok && row) {
      collector.recordSuccess("nhtsa-vpic");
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

  let recallsCount: number | null = null;
  let recalls: VinLookupData["recalls"] = [];
  let complaintsCount: number | null = null;
  let complaintsSample: VinLookupData["complaintsSample"] = [];
  const extraEvIds: string[] = [];

  if (vehicle?.make && vehicle?.model && vehicle?.modelYear) {
    const queryParams = new URLSearchParams({
      make: vehicle.make,
      model: vehicle.model,
      modelYear: vehicle.modelYear,
    }).toString();

    const recallsUrl = `https://api.nhtsa.gov/recalls/recallsByVehicle?${queryParams}`;
    const complaintsUrl = `https://api.nhtsa.gov/complaints/complaintsByVehicle?${queryParams}`;

    const [recallsRes, complaintsRes] = await Promise.allSettled([
      (async () => {
        collector.recordQuery("nhtsa-recalls");
        return fetchJson<NhtsaRecallsResponse>(recallsUrl, options);
      })(),
      (async () => {
        collector.recordQuery("nhtsa-complaints");
        return fetchJson<NhtsaComplaintsResponse>(complaintsUrl, options);
      })(),
    ]);

    if (recallsRes.status === "fulfilled" && recallsRes.value.ok && recallsRes.value.data) {
      collector.recordSuccess("nhtsa-recalls");
      const items = recallsRes.value.data.results ?? [];
      recallsCount = recallsRes.value.data.Count ?? items.length;
      recalls = items.slice(0, 10).map((item) => ({
        campaignNumber: cleanField(item.NHTSACampaignNumber),
        reportDate: cleanField(item.ReportReceivedDate),
        component: cleanField(item.Component),
        summary: cleanField(item.Summary),
        remedy: cleanField(item.Remedy),
      }));
      extraEvIds.push(
        collector.add(
          receiptFromHttp("nhtsa-recalls", recallsRes.value, "official", `${recallsCount} recall campaign(s) for Make/Model/Year`),
        ),
      );
    } else if (recallsRes.status === "rejected") {
      collector.recordFailure("nhtsa-recalls", errorMessage(recallsRes.reason));
    } else if (recallsRes.value.status === 404) {
      collector.recordSuccess("nhtsa-recalls");
      recallsCount = 0;
    } else {
      collector.recordFailure("nhtsa-recalls", `HTTP ${recallsRes.value.status}`);
    }

    if (complaintsRes.status === "fulfilled" && complaintsRes.value.ok && complaintsRes.value.data) {
      collector.recordSuccess("nhtsa-complaints");
      const items = complaintsRes.value.data.results ?? [];
      complaintsCount = complaintsRes.value.data.count ?? items.length;
      complaintsSample = items.slice(0, 5).map((item) => ({
        odiNumber: item.odiNumber ?? null,
        filedDate: cleanField(item.dateComplaintFiled),
        components: cleanField(item.components),
        crash: Boolean(item.crash),
        fire: Boolean(item.fire),
        summary: cleanField(item.summary)?.slice(0, 280) ?? null,
      }));
      extraEvIds.push(
        collector.add(
          receiptFromHttp(
            "nhtsa-complaints",
            complaintsRes.value,
            "official",
            `${complaintsCount} NHTSA consumer complaint(s) for Make/Model/Year`,
          ),
        ),
      );
    } else if (complaintsRes.status === "rejected") {
      collector.recordFailure("nhtsa-complaints", errorMessage(complaintsRes.reason));
    } else if (complaintsRes.value.status === 404) {
      collector.recordSuccess("nhtsa-complaints");
      complaintsCount = 0;
    } else {
      collector.recordFailure("nhtsa-complaints", `HTTP ${complaintsRes.value.status}`);
    }
  }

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
          ],
          evidenceIds: [localEvId, ...(vpicEvId ? [vpicEvId] : []), ...extraEvIds],
          url: decodeUrl,
        },
      ]
    : [];

  const notChecked = collector.notChecked(["nhtsa-vpic"]);
  const status = candidates.length > 0 ? "ok" : notChecked ? "partial" : "not_found";
  const summary =
    candidates.length > 0
      ? `${label} (VIN ${validation.normalized}) — ${recallsCount ?? "?"} NHTSA recall(s), ${complaintsCount ?? "?"} complaint(s).`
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
      recallsCount,
      recalls,
      complaintsCount,
      complaintsSample,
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
