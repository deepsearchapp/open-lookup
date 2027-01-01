import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lookupAddress } from "../src/lookups/address.js";

/** Answers each request by a part of its URL, and keeps the URLs. A number is an HTTP status. */
function sources(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const answer: typeof fetch = async (input) => {
    const url = decodeURIComponent(String(input));
    asked.push(url);
    const body = Object.entries(answers).find(([part]) => url.includes(part))?.[1] ?? 404;
    return typeof body === "number" ? new Response("", { status: body }) : new Response(JSON.stringify(body));
  };
  return { fetch: answer, asked };
}

function osm(displayName: string, lat: number, lon: number, address: Record<string, string>, category = "building") {
  return {
    osm_type: "way",
    osm_id: Math.round(Math.abs(lat) * 1000),
    lat: String(lat),
    lon: String(lon),
    category,
    type: "yes",
    display_name: displayName,
    address: { country_code: "us", ...address },
  };
}

const area = (state: string, county: string, tract: string) => ({
  States: [{ NAME: state }],
  Counties: [{ NAME: county }],
  "Census Tracts": [{ NAME: tract }],
});

function census(matchedAddress: string, y: number, x: number, county: string) {
  const zip = matchedAddress.slice(-5);
  const geographies = area("Census state", county, "Census Tract 1");
  return { result: { addressMatches: [{ matchedAddress, coordinates: { x, y }, addressComponents: { zip }, geographies }] } };
}

const MATCH = "geographies/onelineaddress";
const AREA = "geographies/coordinates";

describe("US addresses in two sources", () => {
  const tower = osm("One World Trade Center, 285, Fulton Street, New York", 40.713, -74.0132, { house_number: "285", postcode: "10048" });

  it("takes county and tract from the place, not from the same address in another town", async () => {
    const res = await lookupAddress("285 Fulton Street, Manhattan, New York City", {
      includeNearby: false,
      ...sources({
        nominatim: [tower],
        [MATCH]: census("285 FULTON ST, YORK, PA, 17403", 39.9543, -76.7139, "York County"),
        [AREA]: { result: { geographies: area("New York", "New York County", "Census Tract 13") } },
      }),
    });
    assert.deepEqual(res.data.usCensus, {
      matchedAddress: null,
      state: "New York",
      county: "New York County",
      tract: "Census Tract 13",
      congressionalDistrict: null,
    });
    assert.match(res.summary, /^One World Trade Center.* · New York County\.$/);
    assert.deepEqual(res.candidates.map(({ label }) => label), [tower.display_name, "285 FULTON ST, YORK, PA, 17403"]);
  });

  it("does without the area request's answer if both sources agree", async () => {
    const { fetch } = sources({
      nominatim: [tower],
      [MATCH]: census("285 FULTON ST, NEW YORK, NY, 10007", 40.7125, -74.0125, "New York County"),
      [AREA]: 503,
    });
    const res = await lookupAddress("285 Fulton Street, New York", { includeNearby: false, fetch });
    assert.equal(res.data.usCensus?.county, "New York County");
    assert.equal(res.data.usCensus?.matchedAddress, "285 FULTON ST, NEW YORK, NY, 10007");
    assert.equal(res.candidates.length, 1);
  });

  it("uses the Census position of an address that OpenStreetMap does not have", async () => {
    const answers = {
      [MATCH]: census("5880 STATE HWY 67, FLORENCE, CO, 81226", 38.36453, -105.10708, "Fremont County"),
      ned10m: { results: [{ elevation: 1582.4 }] },
      overpass: { elements: [{ lat: 38.365, lon: -105.107, tags: { amenity: "prison", name: "ADX Florence" } }] },
    };
    const { fetch, asked } = sources({ nominatim: [], ...answers });
    const res = await lookupAddress("5880 Highway 67 South, Suite 100, Florence, CO 81226", { fetch });
    assert.deepEqual(res.warnings, []);
    assert.equal(res.summary, "5880 STATE HWY 67, FLORENCE, CO, 81226 (38.36453, -105.10708) · elevation 1582m · Fremont County.");
    assert.equal(res.data.primary?.countryCode, "US");
    assert.equal(res.data.primary?.osmUrl, "https://www.openstreetmap.org/?mlat=38.36453&mlon=-105.10708");
    assert.equal(res.data.nearbyContext?.countsByCategory.prison, 1);
    assert.match(res.unknowns.join(), /The US Census estimates a position/);
    assert.equal(asked.filter((url) => url.includes("census.gov")).length, 1);

    const silent = await lookupAddress("5880 Highway 67 South, Florence, CO 81226", sources({ nominatim: 429, ...answers }));
    assert.match(silent.summary, /Fremont County\. Not checked: osm-nominatim \(HTTP 429\)\.$/);
  });

  it("prefers the source that has the building and the ZIP code", async () => {
    const first = async (query: string, places: unknown[], match: unknown) => {
      const { fetch } = sources({ nominatim: places, [MATCH]: match });
      const res = await lookupAddress(query, { includeNearby: false, fetch });
      return res.candidates.map(({ label }) => label);
    };
    const street = osm("Fremont Boulevard, Fremont", 37.5606, -122.0112, { postcode: "94538" }, "highway");
    const fremont = census("48389 FREMONT BLVD, FREMONT, CA, 94538", 37.4867, -121.9421, "Alameda County");
    assert.deepEqual(await first("48389 Fremont Boulevard, Fremont, CA 94538", [street], fremont), [
      "48389 FREMONT BLVD, FREMONT, CA, 94538",
      "Fremont Boulevard, Fremont",
    ]);

    const building = osm("48389, Fremont Boulevard", 37.4868, -121.942, { house_number: "48389", postcode: "94538" });
    assert.deepEqual(await first("48389 Fremont Boulevard, Fremont, CA 94538", [street, building], fremont), [
      "48389, Fremont Boulevard",
      "Fremont Boulevard, Fremont",
    ]);

    const pelham = osm("85, 5th Avenue, Pelham", 40.912, -73.8095, { house_number: "85", postcode: "10803" });
    const fifth = census("85 5TH AVE, NEW YORK, NY, 10003", 40.7375, -73.9924, "New York County");
    assert.deepEqual(await first("85 Fifth Avenue, New York, NY 10003-3019", [pelham], fifth), [
      "85 5TH AVE, NEW YORK, NY, 10003",
      "85, 5th Avenue, Pelham",
    ]);

    const bar = osm("Sixty Vines, 1415, Vantage Park Drive", 35.2201, -80.8535, { house_number: "1415", postcode: "28203" });
    const park = census("1415 PARK DR, CHARLOTTE, NC, 28204", 35.2134, -80.8284, "Mecklenburg County");
    assert.deepEqual(await first("1415 Vantage Park Drive, Charlotte, NC 28203", [bar], park), [
      "Sixty Vines, 1415, Vantage Park Drive",
      "1415 PARK DR, CHARLOTTE, NC, 28204",
    ]);
  });
});

describe("a place that is not the building", () => {
  it("says which number is missing, so the street is not taken for the address", async () => {
    const warnings = async (query: string, place: unknown) =>
      (await lookupAddress(query, { includeNearby: false, ...sources({ nominatim: [place] }) })).warnings;
    const street = osm("Fontanastraße, Favoriten, Wien, 1100, Österreich", 48.15, 16.39, { country_code: "at" }, "highway");
    assert.deepEqual(await warnings("Fontanastraße 3, 1100 Wien", street), [
      'OpenStreetMap has no match for "3", so this is the position of Fontanastraße as a whole. The address can be far from it.',
    ]);
    assert.deepEqual(await warnings("Fontanastraße, 1100 Wien", street), []);
    assert.deepEqual(await warnings("48.1501, 16.3902", street), []);
    const house = osm("3, Fontanastraße, Wien, 1100, Österreich", 48.15, 16.39, { country_code: "at", house_number: "3" });
    assert.deepEqual(await warnings("Fontanastraße 3/4/41, 1100 Wien", house), []);
  });
});

describe("elevation", () => {
  const elevation = async (country: string, answers: Record<string, unknown>) => {
    const place = osm("Example", 40.75797, -73.98554, { country_code: country });
    const { fetch, asked } = sources({ nominatim: [place], ...answers });
    const { data, summary, unknowns } = await lookupAddress("Example", { includeNearby: false, fetch });
    return {
      meters: data.elevationMeters,
      type: data.elevationType,
      text: summary.match(/ · elevation (.*)\.$/)?.[1],
      explained: unknowns.some((unknown) => unknown.includes("buildings and trees")),
      sources: asked.filter((url) => /elevation|ned10m/.test(url)).map((url) => new URL(url).hostname),
    };
  };

  it("is the height of the ground in the US", async () => {
    const answers = { ned10m: { results: [{ elevation: 14.63 }] }, "open-meteo": { elevation: [135] } };
    assert.deepEqual(await elevation("us", answers), {
      meters: 14.63,
      type: "ground",
      text: "15m",
      explained: false,
      sources: ["api.opentopodata.org"],
    });
  });

  it("can include buildings elsewhere, and says so", async () => {
    const surface = { meters: 20, type: "surface", text: "20m (can include buildings)", explained: true };
    const answers = { ned10m: { results: [{ elevation: null }] }, "open-meteo": { elevation: [20] } };
    assert.deepEqual(await elevation("gb", answers), { ...surface, sources: ["api.open-meteo.com"] });

    const both = ["api.opentopodata.org", "api.open-meteo.com"];
    assert.deepEqual(await elevation("us", answers), { ...surface, sources: both });
    assert.deepEqual(await elevation("us", { ...answers, ned10m: 429 }), { ...surface, sources: both });
  });
});

describe("nearby places", () => {
  const piccadilly = osm("Piccadilly Circus", 51.51, -0.134, { country_code: "gb" });

  it("counts every place, also those drawn as an outline, and names the nearest", async () => {
    const cafes = Array.from({ length: 60 }, (_, i) => ({
      type: "node",
      lat: 51.5135 - i * 0.00005,
      lon: -0.134,
      tags: { amenity: "cafe", name: `Cafe ${i}` },
    }));
    const { fetch, asked } = sources({
      nominatim: [piccadilly],
      overpass: {
        elements: [
          { type: "node", lat: 51.51, lon: -0.1341, tags: { public_transport: "platform" } },
          ...cafes,
          { type: "way", center: { lat: 51.5101, lon: -0.134 }, tags: { leisure: "park", name: "Garden" } },
          { type: "relation", center: { lat: 51.5135, lon: -0.134 }, tags: { leisure: "park", name: "Far Park" } },
        ],
      },
    });
    const { data, evidence } = await lookupAddress("Piccadilly Circus", { fetch });
    assert.deepEqual(Object.entries(data.nearbyContext?.countsByCategory ?? {}), [["cafe", 60], ["park", 2], ["platform", 1]]);
    assert.deepEqual(data.nearbyContext?.samplePlaces.slice(0, 2), [
      { name: "Garden", category: "park" },
      { name: "Cafe 59", category: "cafe" },
    ]);
    assert.equal(data.nearbyContext?.samplePlaces.length, 10);
    assert.match(evidence.find(({ source }) => source === "osm-overpass")?.excerpt ?? "", /^63 nearby/);
    const query = asked.find((url) => url.includes("overpass")) ?? "";
    assert.match(query, /nwr\(around:400,51\.51000,-0\.13400\)\[leisure\];/);
    assert.match(query, /out tags center;$/);
  });

  it("does not report nothing nearby when Overpass ran out of time", async () => {
    const remark = 'runtime error: Query timed out in "query" at line 1 after 3 seconds.';
    const { fetch } = sources({ nominatim: [piccadilly], overpass: { elements: [], remark } });
    const res = await lookupAddress("Piccadilly Circus", { fetch });
    assert.equal(res.data.nearbyContext, null);
    assert.deepEqual(res.meta.sourcesFailed.filter(({ source }) => source === "osm-overpass"), [{ source: "osm-overpass", error: remark }]);
  });
});
