import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, nowIso, receiptFromHttp } from "../core/http.js";
import {
  SCHEMA_VERSION,
  type AddressLookupOptions,
  type CandidateIdentity,
  type LookupResult,
} from "../types.js";

export interface AddressPlaceCandidate {
  displayName: string;
  latitude: number;
  longitude: number;
  category: string | null;
  type: string | null;
  countryCode: string | null;
  addressParts: Record<string, string>;
  osmUrl: string;
  evidenceId: string;
}

export interface AddressLookupData {
  placeOnlyPolicy: true;
  primary: AddressPlaceCandidate | null;
  elevationMeters: number | null;
  usCensus: {
    matchedAddress: string;
    state: string | null;
    county: string | null;
    tract: string | null;
    congressionalDistrict: string | null;
  } | null;
  nearbyContext: {
    radiusMeters: number;
    countsByCategory: Record<string, number>;
    samplePlaces: Array<{ name: string; category: string }>;
  } | null;
}

interface NominatimRow {
  place_id?: number;
  osm_type?: string;
  osm_id?: number;
  lat?: string;
  lon?: string;
  category?: string;
  type?: string;
  display_name?: string;
  address?: Record<string, string>;
}

interface UsCensusResponse {
  result?: {
    addressMatches?: Array<{
      matchedAddress?: string;
      geographies?: {
        States?: Array<{ NAME?: string }>;
        Counties?: Array<{ NAME?: string }>;
        "Census Tracts"?: Array<{ NAME?: string; GEOID?: string }>;
        [key: string]: Array<{ NAME?: string; BASENAME?: string }> | undefined;
      };
    }>;
  };
}

interface OpenMeteoElevationResponse {
  elevation?: number[];
}

interface OverpassResponse {
  elements?: Array<{
    tags?: Record<string, string>;
  }>;
}

export async function lookupAddress(
  rawAddress: string,
  options: AddressLookupOptions = {},
): Promise<LookupResult<AddressLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  const trimmed = rawAddress.trim();
  const includeNearby = options.includeNearby ?? true;
  const radiusMeters = Math.max(50, Math.min(2000, options.radiusMeters ?? 400));
  const warnings: string[] = [];
  const unknowns: string[] = [
    "open-lookup address returns place, geography, and public-context facts ONLY — it intentionally never searches or returns resident or homeowner names.",
    "OpenStreetMap coverage and nearby POIs vary by neighborhood and do not replace official parcel or zoning records.",
  ];

  if (!trimmed) {
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "address",
      query: rawAddress,
      normalizedQuery: "",
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "error",
      summary: "Address query cannot be empty.",
      candidates: [],
      data: {
        placeOnlyPolicy: true,
        primary: null,
        elevationMeters: null,
        usCensus: null,
        nearbyContext: null,
      },
      warnings: ["Provide a street address, city, or landmark."],
      unknowns,
      evidence: [],
      meta: collector.meta(startedAt),
    };
  }

  // 1. OSM Nominatim
  const nomUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(trimmed)}&format=jsonv2&addressdetails=1&limit=5`;
  collector.recordQuery("osm-nominatim");
  let places: AddressPlaceCandidate[] = [];
  try {
    const res = await fetchJson<NominatimRow[]>(nomUrl, options);
    if (res.ok && Array.isArray(res.data)) {
      collector.recordSuccess("osm-nominatim");
      if (res.data.length > 0) {
        const evId = collector.add(
          receiptFromHttp("osm-nominatim", res, "verified", `${res.data.length} OpenStreetMap place candidate(s)`),
        );
        places = res.data
          .map((row): AddressPlaceCandidate | null => {
            const lat = Number(row.lat);
            const lon = Number(row.lon);
            if (!row.display_name || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
            const osmType = row.osm_type ?? "node";
            const osmUrl = row.osm_id
              ? `https://www.openstreetmap.org/${osmType}/${row.osm_id}`
              : `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}`;
            return {
              displayName: row.display_name,
              latitude: lat,
              longitude: lon,
              category: row.category ?? null,
              type: row.type ?? null,
              countryCode: row.address?.country_code?.toUpperCase() ?? null,
              addressParts: row.address ?? {},
              osmUrl,
              evidenceId: evId,
            };
          })
          .filter((x): x is AddressPlaceCandidate => Boolean(x));
      }
    } else {
      collector.recordFailure("osm-nominatim", `HTTP ${res.status}`);
    }
  } catch (err) {
    collector.recordFailure("osm-nominatim", errorMessage(err));
  }

  const primary = places[0] ?? null;

  // 2. Parallel enrichments: Elevation + US Census (if US) + Overpass nearby context
  const shouldQueryUsCensus = !primary || primary.countryCode === "US";
  const [elevationRes, censusRes, nearbyRes] = await Promise.all([
    primary ? queryElevation(primary.latitude, primary.longitude, collector, options) : Promise.resolve(null),
    shouldQueryUsCensus ? queryUsCensus(trimmed, collector, options) : Promise.resolve(null),
    primary && includeNearby
      ? queryOverpassNearby(primary.latitude, primary.longitude, radiusMeters, collector, options)
      : Promise.resolve(null),
  ]);

  const candidates: CandidateIdentity[] = places.map((place, index) => {
    const signals: string[] = [
      `Coordinates: ${place.latitude.toFixed(5)}, ${place.longitude.toFixed(5)}`,
    ];
    if (place.category || place.type) {
      signals.push(`Place type: ${[place.category, place.type].filter(Boolean).join("/")}`);
    }
    if (index === 0 && elevationRes?.meters !== null && elevationRes?.meters !== undefined) {
      signals.push(`Elevation: ${Math.round(elevationRes.meters)}m`);
    }
    if (index === 0 && censusRes?.data?.county) {
      signals.push(`US Census: ${censusRes.data.county}, ${censusRes.data.state ?? ""}`.trim());
    }
    const evIds = [place.evidenceId];
    if (index === 0 && elevationRes?.evId) evIds.push(elevationRes.evId);
    if (index === 0 && censusRes?.evId) evIds.push(censusRes.evId);
    if (index === 0 && nearbyRes?.evId) evIds.push(nearbyRes.evId);

    return {
      id: `place:${place.latitude.toFixed(5)},${place.longitude.toFixed(5)}`,
      label: place.displayName,
      kind: "place",
      confidence: index === 0 ? 0.9 : 0.72,
      summary: signals.join(" · "),
      identifiers: {
        latitude: place.latitude,
        longitude: place.longitude,
        countryCode: place.countryCode,
        postcode: place.addressParts.postcode ?? null,
        category: place.category,
        type: place.type,
      },
      signals,
      evidenceIds: evIds,
      url: place.osmUrl,
    };
  });

  if (places.length > 1) {
    warnings.push(`Found ${places.length} distinct place matches; verify coordinates and city/country before selecting one.`);
  }

  const geocoders = ["osm-nominatim", "us-census-geocoder"];
  const emptyStatus = collector.emptyStatus(geocoders);
  const status = primary || censusRes?.data ? "ok" : emptyStatus;
  const summary = primary
    ? `${primary.displayName} (${primary.latitude.toFixed(5)}, ${primary.longitude.toFixed(5)})${elevationRes?.meters !== null && elevationRes?.meters !== undefined ? ` · elevation ${Math.round(elevationRes.meters)}m` : ""}${censusRes?.data?.county ? ` · ${censusRes.data.county}` : ""}.`
    : (censusRes?.data
        ? `US Census matched ${censusRes.data.matchedAddress}${censusRes.data.county ? ` · ${censusRes.data.county}` : ""}.${collector.failures(["osm-nominatim"]).length > 0 ? "" : " No OpenStreetMap match."}`
        : emptyStatus === "error"
          ? `Could not look up "${trimmed}".`
          : `No place matches found in OpenStreetMap or US Census for "${trimmed}".`) + collector.notChecked(geocoders);

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "address",
    query: rawAddress,
    normalizedQuery: primary?.displayName ?? trimmed,
    retrievedAt: nowIso(),
    mode: "free-public",
    status,
    summary,
    candidates,
    data: {
      placeOnlyPolicy: true,
      primary,
      elevationMeters: elevationRes?.meters ?? null,
      usCensus: censusRes?.data ?? null,
      nearbyContext: nearbyRes?.data ?? null,
    },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint({
      reason: "For a full property & place report (still place-only, never resident names), escalate to DeepSearch.",
      command: `open-lookup address "${trimmed}" --deep`,
    }),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}

async function queryElevation(
  lat: number,
  lon: number,
  collector: EvidenceCollector,
  options: AddressLookupOptions,
): Promise<{ meters: number | null; evId: string | null }> {
  const url = `https://api.open-meteo.com/v1/elevation?latitude=${lat.toFixed(5)}&longitude=${lon.toFixed(5)}`;
  collector.recordQuery("open-meteo-elevation");
  try {
    const res = await fetchJson<OpenMeteoElevationResponse>(url, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 6_000, 6_000),
    });
    if (!res.ok || !res.data || !Array.isArray(res.data.elevation)) {
      collector.recordFailure("open-meteo-elevation", `HTTP ${res.status}`);
      return { meters: null, evId: null };
    }
    collector.recordSuccess("open-meteo-elevation");
    const meters = typeof res.data.elevation[0] === "number" ? res.data.elevation[0] : null;
    const evId =
      meters !== null
        ? collector.add(receiptFromHttp("open-meteo-elevation", res, "verified", `Elevation ${Math.round(meters)}m`))
        : null;
    return { meters, evId };
  } catch (err) {
    collector.recordFailure("open-meteo-elevation", errorMessage(err));
    return { meters: null, evId: null };
  }
}

async function queryUsCensus(
  address: string,
  collector: EvidenceCollector,
  options: AddressLookupOptions,
): Promise<{ data: AddressLookupData["usCensus"]; evId: string | null }> {
  const url = `https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&vintage=Current_Current&format=json`;
  collector.recordQuery("us-census-geocoder");
  try {
    const res = await fetchJson<UsCensusResponse>(url, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 7_000, 7_000),
    });
    if (!res.ok || !res.data) {
      collector.recordFailure("us-census-geocoder", `HTTP ${res.status}`);
      return { data: null, evId: null };
    }
    collector.recordSuccess("us-census-geocoder");
    const match = res.data.result?.addressMatches?.[0];
    if (!match?.matchedAddress) return { data: null, evId: null };
    const geos = match.geographies ?? {};
    const congKey = Object.keys(geos).find((k) => k.toLowerCase().includes("congressional"));
    const data: NonNullable<AddressLookupData["usCensus"]> = {
      matchedAddress: match.matchedAddress,
      state: geos.States?.[0]?.NAME ?? null,
      county: geos.Counties?.[0]?.NAME ?? null,
      tract: geos["Census Tracts"]?.[0]?.NAME ?? null,
      congressionalDistrict: congKey ? geos[congKey]?.[0]?.NAME ?? null : null,
    };
    const evId = collector.add(
      receiptFromHttp("us-census-geocoder", res, "official", `US Census match: ${data.matchedAddress}`),
    );
    return { data, evId };
  } catch (err) {
    collector.recordFailure("us-census-geocoder", errorMessage(err));
    return { data: null, evId: null };
  }
}

async function queryOverpassNearby(
  lat: number,
  lon: number,
  radiusMeters: number,
  collector: EvidenceCollector,
  options: AddressLookupOptions,
): Promise<{ data: AddressLookupData["nearbyContext"]; evId: string | null }> {
  const query = `[out:json][timeout:3];(node(around:${radiusMeters},${lat.toFixed(5)},${lon.toFixed(5)})[amenity];node(around:${radiusMeters},${lat.toFixed(5)},${lon.toFixed(5)})[public_transport];node(around:${radiusMeters},${lat.toFixed(5)},${lon.toFixed(5)})[leisure];);out tags 40;`;
  const url = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(query)}`;
  collector.recordQuery("osm-overpass");
  try {
    const res = await fetchJson<OverpassResponse>(url, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 3_500, 3_500),
    });
    if (!res.ok || !res.data || !Array.isArray(res.data.elements)) {
      collector.recordFailure("osm-overpass", `HTTP ${res.status}`);
      return { data: null, evId: null };
    }
    collector.recordSuccess("osm-overpass");
    const counts: Record<string, number> = {};
    const samplePlaces: Array<{ name: string; category: string }> = [];
    for (const el of res.data.elements) {
      const tags = el.tags;
      if (!tags) continue;
      const category = tags.amenity ?? tags.public_transport ?? tags.leisure;
      if (!category) continue;
      counts[category] = (counts[category] ?? 0) + 1;
      if (tags.name && samplePlaces.length < 10) {
        samplePlaces.push({ name: tags.name, category });
      }
    }
    const evId = collector.add(
      receiptFromHttp(
        "osm-overpass",
        res,
        "verified",
        `${res.data.elements.length} nearby OSM feature(s) within ${radiusMeters}m`,
      ),
    );
    return {
      data: {
        radiusMeters,
        countsByCategory: counts,
        samplePlaces,
      },
      evId,
    };
  } catch (err) {
    collector.recordFailure("osm-overpass", errorMessage(err));
    return { data: null, evId: null };
  }
}
