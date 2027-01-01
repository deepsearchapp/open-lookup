import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, nowIso, receiptFromHttp, type FetchJsonResult } from "../core/http.js";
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
  /** A "surface" height is measured from above, so it can include buildings and trees. */
  elevationType: "ground" | "surface" | null;
  /** The area around `primary`. */
  usCensus: {
    /** Null if the US Census does not know this address, or only knows it somewhere else. */
    matchedAddress: string | null;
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

interface UsCensusGeographies {
  States?: Array<{ NAME?: string }>;
  Counties?: Array<{ NAME?: string }>;
  "Census Tracts"?: Array<{ NAME?: string; GEOID?: string }>;
  [key: string]: Array<{ NAME?: string; BASENAME?: string }> | undefined;
}

interface UsCensusResponse {
  result?: {
    /** The answer to an address. */
    addressMatches?: Array<{
      matchedAddress?: string;
      coordinates?: { x?: number; y?: number };
      addressComponents?: { city?: string; state?: string; zip?: string };
      geographies?: UsCensusGeographies;
    }>;
    /** The answer to coordinates. */
    geographies?: UsCensusGeographies;
  };
}

interface UsCensusFacts {
  data: NonNullable<AddressLookupData["usCensus"]>;
  evId: string;
}

interface ElevationResponse {
  /** OpenTopoData. Null where it has no data. */
  results?: Array<{ elevation?: number | null }>;
  /** Open-Meteo. */
  elevation?: number[];
}

interface OverpassResponse {
  elements?: Array<{
    lat?: number;
    lon?: number;
    /** The middle of a way or relation. */
    center?: { lat?: number; lon?: number };
    tags?: Record<string, string>;
  }>;
  /** Overpass reports here, with HTTP 200, that a query ran out of time or memory. */
  remark?: string;
}

const ELEVATION_SOURCES = [
  {
    // The ground heights of the US Geological Survey, whose own service often takes 10 seconds to answer.
    source: "opentopodata-ned",
    type: "ground",
    url: (lat: string, lon: string) => `https://api.opentopodata.org/v1/ned10m?locations=${lat},${lon}`,
    read: (data: ElevationResponse) => data.results?.[0]?.elevation,
  },
  {
    source: "open-meteo-elevation",
    type: "surface",
    url: (lat: string, lon: string) => `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`,
    read: (data: ElevationResponse) => data.elevation?.[0],
  },
] as const;

const NEARBY_KEYS = ["amenity", "public_transport", "leisure"];
/** Central London has 11,570 of these places within 2 km: 4.3 MB. */
const OVERPASS_MAX_BYTES = 20_000_000;

/** Two sources can place the same address this far apart, as on a campus. */
const SAME_PLACE_METERS = 500;

function mapUrl(lat: number, lon: number): string {
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}`;
}

type Position = Pick<AddressPlaceCandidate, "latitude" | "longitude">;

/** Close enough for places in the same town. */
function metersBetween(a: Position, b: Position): number {
  const eastWest = (a.longitude - b.longitude) * Math.cos((a.latitude * Math.PI) / 180);
  return Math.hypot(a.latitude - b.latitude, eastWest) * 111_195;
}

/**
 * Adds the US Census match, unless OpenStreetMap has it too. OpenStreetMap knows more about a place, but for some
 * addresses it only finds the street, or the same address in another town. Then the match goes first.
 */
function addCensusMatch(
  found: AddressPlaceCandidate[],
  match: AddressPlaceCandidate,
  query: string,
): AddressPlaceCandidate[] {
  const isHouse = (place: AddressPlaceCandidate) => Boolean(place.addressParts.house_number);
  const zips: string[] = query.match(/\b\d{5}\b/g) ?? [];
  const hasZip = (place: AddressPlaceCandidate) => zips.includes(place.addressParts.postcode?.slice(0, 5) ?? "");

  const same = found.find((place) => isHouse(place) && metersBetween(place, match) <= SAME_PLACE_METERS);
  const places = same ? found : [...found, match];
  const [first] = found;
  if (first && isHouse(first) && (hasZip(first) || !hasZip(match))) return places;
  const best = same ?? match;
  return [best, ...places.filter((place) => place !== best)];
}

/** The number that a place without a house number leaves out, as in "15 East 5th Street" for all of East 5th Street. */
function missingNumber(query: string, place: AddressPlaceCandidate): string | undefined {
  // The words of a question with nothing but coordinates are never in the name.
  if (place.addressParts.house_number || !/\p{L}{3}/u.test(query)) return undefined;
  const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
  const found = words(place.displayName);
  return words(query).find((word) => /\d/.test(word) && !found.includes(word));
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
        elevationType: null,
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
              : mapUrl(lat, lon);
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

  // 2. US Census address match (if US)
  const match = !places[0] || places[0].countryCode === "US" ? await matchUsCensus(trimmed, collector, options) : null;
  if (match?.place) places = addCensusMatch(places, match.place, trimmed);
  const primary = places[0] ?? null;

  // 3. Parallel enrichments of that place: Elevation + US Census area (if US) + Overpass nearby context
  const [elevationRes, areaRes, nearbyRes] = await Promise.all([
    primary ? queryElevation(primary, collector, options) : null,
    primary?.countryCode === "US" && primary !== match?.place ? queryUsCensusArea(primary, collector, options) : null,
    primary && includeNearby ? queryOverpassNearby(primary, radiusMeters, collector, options) : null,
  ]);
  // The Census can match the same street and number in another town, which says nothing about this place.
  const ownMatch =
    !primary || !match?.place || metersBetween(primary, match.place) <= SAME_PLACE_METERS ? match : null;
  const usCensus = areaRes
    ? { ...areaRes.data, matchedAddress: ownMatch?.data.matchedAddress ?? null }
    : (ownMatch?.data ?? null);
  const elevation = elevationRes
    ? `${Math.round(elevationRes.meters)}m${elevationRes.type === "surface" ? " (can include buildings)" : ""}`
    : null;
  if (elevationRes?.type === "surface") {
    unknowns.push(
      "The elevation is a satellite measurement of the surface over about 90 m, so buildings and trees can make it higher than the ground.",
    );
  }
  if (primary && primary === match?.place) {
    unknowns.push(
      "The US Census estimates a position from the house number's place along the street, so it can be off by a few hundred meters.",
    );
  }

  const candidates: CandidateIdentity[] = places.map((place, index) => {
    const signals: string[] = [
      `Coordinates: ${place.latitude.toFixed(5)}, ${place.longitude.toFixed(5)}`,
    ];
    if (place.category || place.type) {
      signals.push(`Place type: ${[place.category, place.type].filter(Boolean).join("/")}`);
    }
    if (index === 0 && elevation) {
      signals.push(`Elevation: ${elevation}`);
    }
    if (index === 0 && usCensus?.county) {
      signals.push(`US Census: ${usCensus.county}, ${usCensus.state ?? ""}`.trim());
    }
    const evIds = [place.evidenceId];
    if (index === 0) {
      for (const evId of [elevationRes?.evId, ownMatch?.evId, areaRes?.evId, nearbyRes?.evId]) {
        if (evId && !evIds.includes(evId)) evIds.push(evId);
      }
    }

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

  const missing = primary ? missingNumber(trimmed, primary) : undefined;
  if (primary && missing) {
    warnings.push(
      `OpenStreetMap has no match for "${missing}", so this is the position of ${primary.displayName.split(",")[0]} as a whole. The address can be far from it.`,
    );
  }
  if (places.length > 1) {
    warnings.push(`Found ${places.length} distinct place matches; verify coordinates and city/country before selecting one.`);
  }

  const geocoders = ["osm-nominatim", "us-census-geocoder"];
  const emptyStatus = collector.emptyStatus(geocoders);
  const status = primary || usCensus ? "ok" : emptyStatus;
  const summary = primary
    ? `${primary.displayName} (${primary.latitude.toFixed(5)}, ${primary.longitude.toFixed(5)})${elevation ? ` · elevation ${elevation}` : ""}${usCensus?.county ? ` · ${usCensus.county}` : ""}.${collector.notChecked(["osm-nominatim"])}`
    : (usCensus
        ? `US Census matched ${usCensus.matchedAddress}${usCensus.county ? ` · ${usCensus.county}` : ""}.${collector.failures(["osm-nominatim"]).length > 0 ? "" : " No OpenStreetMap match."}`
        : emptyStatus === "error"
          ? `Could not look up "${trimmed}".`
          : `No place matches found in OpenStreetMap or US Census for "${trimmed}".`) + collector.notChecked(geocoders);

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "address",
    query: rawAddress,
    // The name of a whole street would leave out the house number that was asked about.
    normalizedQuery: primary && !missing ? primary.displayName : trimmed,
    retrievedAt: nowIso(),
    mode: "free-public",
    status,
    summary,
    candidates,
    data: {
      placeOnlyPolicy: true,
      primary,
      elevationMeters: elevationRes?.meters ?? null,
      elevationType: elevationRes?.type ?? null,
      usCensus,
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
  place: AddressPlaceCandidate,
  collector: EvidenceCollector,
  options: AddressLookupOptions,
): Promise<{ meters: number; type: "ground" | "surface"; evId: string } | null> {
  for (const { source, type, url, read } of ELEVATION_SOURCES) {
    if (type === "ground" && place.countryCode !== "US") continue;
    collector.recordQuery(source);
    try {
      const res = await fetchJson<ElevationResponse>(url(place.latitude.toFixed(5), place.longitude.toFixed(5)), {
        ...options,
        timeoutMs: Math.min(options.timeoutMs ?? 6_000, 6_000),
      });
      const meters = res.ok && res.data ? read(res.data) : undefined;
      if (meters === undefined) {
        collector.recordFailure(source, res.ok ? "unreadable answer" : `HTTP ${res.status}`);
        continue;
      }
      collector.recordSuccess(source);
      if (meters === null) continue;
      const evId = collector.add(
        receiptFromHttp(source, res, "verified", `Elevation of the ${type} ${Math.round(meters)}m`),
      );
      return { meters, type, evId };
    } catch (err) {
      collector.recordFailure(source, errorMessage(err));
    }
  }
  return null;
}

async function askUsCensus(
  path: "onelineaddress" | "coordinates",
  query: Record<string, string>,
  collector: EvidenceCollector,
  options: AddressLookupOptions,
): Promise<FetchJsonResult<UsCensusResponse> | null> {
  const params = new URLSearchParams({
    ...query,
    benchmark: "Public_AR_Current",
    vintage: "Current_Current",
    format: "json",
  });
  const url = `https://geocoding.geo.census.gov/geocoder/geographies/${path}?${params}`;
  collector.recordQuery("us-census-geocoder");
  try {
    const res = await fetchJson<UsCensusResponse>(url, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 7_000, 7_000),
    });
    if (res.ok && res.data) {
      collector.recordSuccess("us-census-geocoder");
      return res;
    }
    collector.recordFailure("us-census-geocoder", `HTTP ${res.status}`);
  } catch (err) {
    collector.recordFailure("us-census-geocoder", errorMessage(err));
  }
  return null;
}

function usCensusFacts(geos: UsCensusGeographies, matchedAddress: string | null): UsCensusFacts["data"] {
  const congKey = Object.keys(geos).find((k) => k.toLowerCase().includes("congressional"));
  return {
    matchedAddress,
    state: geos.States?.[0]?.NAME ?? null,
    county: geos.Counties?.[0]?.NAME ?? null,
    tract: geos["Census Tracts"]?.[0]?.NAME ?? null,
    congressionalDistrict: congKey ? geos[congKey]?.[0]?.NAME ?? null : null,
  };
}

async function matchUsCensus(
  address: string,
  collector: EvidenceCollector,
  options: AddressLookupOptions,
): Promise<(UsCensusFacts & { place: AddressPlaceCandidate | null }) | null> {
  const res = await askUsCensus("onelineaddress", { address }, collector, options);
  const match = res?.data?.result?.addressMatches?.[0];
  if (!res || !match?.matchedAddress) return null;
  const evId = collector.add(
    receiptFromHttp("us-census-geocoder", res, "official", `US Census match: ${match.matchedAddress}`),
  );
  const { x, y } = match.coordinates ?? {};
  const { city, state, zip } = match.addressComponents ?? {};
  const [house_number = ""] = match.matchedAddress.split(" ");
  const place: AddressPlaceCandidate | null =
    x === undefined || y === undefined
      ? null
      : {
          displayName: match.matchedAddress,
          latitude: y,
          longitude: x,
          category: null,
          type: "address",
          countryCode: "US",
          addressParts: { house_number, ...(city && { city }), ...(state && { state }), ...(zip && { postcode: zip }) },
          osmUrl: mapUrl(y, x),
          evidenceId: evId,
        };
  return { data: usCensusFacts(match.geographies ?? {}, match.matchedAddress), evId, place };
}

/** The county, tract and district around a place. */
async function queryUsCensusArea(
  place: AddressPlaceCandidate,
  collector: EvidenceCollector,
  options: AddressLookupOptions,
): Promise<UsCensusFacts | null> {
  const at = { x: String(place.longitude), y: String(place.latitude) };
  const res = await askUsCensus("coordinates", at, collector, options);
  const data = usCensusFacts(res?.data?.result?.geographies ?? {}, null);
  if (!res || !data.state) return null;
  const area = [data.tract, data.county, data.state].filter(Boolean).join(", ");
  return { data, evId: collector.add(receiptFromHttp("us-census-geocoder", res, "official", `US Census area: ${area}`)) };
}

async function queryOverpassNearby(
  place: AddressPlaceCandidate,
  radiusMeters: number,
  collector: EvidenceCollector,
  options: AddressLookupOptions,
): Promise<{ data: AddressLookupData["nearbyContext"]; evId: string } | null> {
  const around = `(around:${radiusMeters},${place.latitude.toFixed(5)},${place.longitude.toFixed(5)})`;
  const query = `[out:json][timeout:3];(${NEARBY_KEYS.map((key) => `nwr${around}[${key}];`).join("")});out tags center;`;
  const url = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(query)}`;
  collector.recordQuery("osm-overpass");
  try {
    const res = await fetchJson<OverpassResponse>(url, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 6_000, 6_000),
      maxBytes: OVERPASS_MAX_BYTES,
    });
    const { elements, remark } = res.data ?? {};
    if (!res.ok || !Array.isArray(elements) || remark?.startsWith("runtime error")) {
      collector.recordFailure("osm-overpass", remark ?? (res.ok ? "unreadable answer" : `HTTP ${res.status}`));
      return null;
    }
    collector.recordSuccess("osm-overpass");
    const counts = new Map<string, number>();
    const named: Array<{ name: string; category: string; meters: number }> = [];
    for (const { tags = {}, center, ...node } of elements) {
      const category = NEARBY_KEYS.map((key) => tags[key]).find(Boolean);
      if (!category) continue;
      counts.set(category, (counts.get(category) ?? 0) + 1);
      const { lat: latitude = 0, lon: longitude = 0 } = center ?? node;
      if (tags.name) named.push({ name: tags.name, category, meters: metersBetween(place, { latitude, longitude }) });
    }
    const evId = collector.add(
      receiptFromHttp(
        "osm-overpass",
        res,
        "verified",
        `${elements.length} nearby OSM feature(s) within ${radiusMeters}m`,
      ),
    );
    return {
      data: {
        radiusMeters,
        countsByCategory: Object.fromEntries([...counts].sort(([, a], [, b]) => b - a)),
        samplePlaces: named
          .sort((a, b) => a.meters - b.meters)
          .slice(0, 10)
          .map(({ name, category }) => ({ name, category })),
      },
      evId,
    };
  } catch (err) {
    collector.recordFailure("osm-overpass", errorMessage(err));
    return null;
  }
}
