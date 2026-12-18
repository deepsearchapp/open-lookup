import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { escalateToDeepSearch } from "../src/deepsearch/client.js";
import { lookupAddress } from "../src/lookups/address.js";
import { lookupCompany } from "../src/lookups/company.js";
import { lookupEmail } from "../src/lookups/email.js";
import { lookupHandle } from "../src/lookups/handle.js";

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("lookupCompany", () => {
  it("keeps distinct SEC and GLEIF legal entities separate across jurisdictions", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.gleif.org")) {
        return jsonResp({
          data: [
            {
              id: "549300EXAMPLEUS00001",
              attributes: {
                lei: "549300EXAMPLEUS00001",
                entity: {
                  legalName: { name: "Acme Holdings, Inc." },
                  jurisdiction: "US-DE",
                  status: "ACTIVE",
                },
              },
            },
            {
              id: "549300EXAMPLEIE00002",
              attributes: {
                lei: "549300EXAMPLEIE00002",
                entity: {
                  legalName: { name: "Acme Payments Europe, Limited" },
                  jurisdiction: "IE",
                  status: "ACTIVE",
                },
              },
            },
          ],
        });
      }
      if (url.includes("company_tickers.json")) {
        return jsonResp({
          "0": { cik_str: 320193, ticker: "ACME", title: "Acme Holdings, Inc." },
        });
      }
      if (url.includes("data.sec.gov/submissions/")) {
        return jsonResp({
          cik: "0000320193",
          name: "Acme Holdings, Inc.",
          sic: "7372",
          sicDescription: "SERVICES-PREPACKAGED SOFTWARE",
          stateOfIncorporation: "DE",
          filings: {
            recent: {
              form: ["10-K", "8-K"],
              filingDate: ["2026-10-30", "2026-11-12"],
              accessionNumber: ["0000-26-0001", "0000-26-0002"],
            },
          },
        });
      }
      if (url.includes("api.github.com/orgs/")) {
        return jsonResp({
          login: "acme",
          name: "Acme",
          is_verified: true,
          public_repos: 42,
          followers: 1000,
          html_url: "https://github.com/acme",
        });
      }
      return jsonResp({}, 404);
    };

    const res = await lookupCompany("Acme", { fetch: mockFetch });
    assert.equal(res.status, "ok");
    assert.equal(res.data.secFilers.length, 1);
    assert.equal(res.data.gleifEntities.length, 2);
    assert.equal(res.data.githubOrgs.length, 1);
    assert.equal(res.candidates.length, 4);
    assert.ok(res.warnings.some((w) => w.includes("distinct corporate/registry candidates")));
  });
});

describe("lookupHandle", () => {
  it("keeps platform profiles separate and surfaces shared-domain crossLinkHints", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.github.com/users/")) {
        return jsonResp({
          login: "ada",
          name: "Ada Example",
          bio: "Building analytical engines",
          blog: "https://ada.example.org",
          html_url: "https://github.com/ada",
          public_repos: 12,
          followers: 500,
          created_at: "2015-01-01T00:00:00Z",
        });
      }
      if (url.includes("public.api.bsky.app")) {
        return jsonResp({
          handle: "ada.bsky.social",
          displayName: "Ada Example",
          description: "Notes at https://ada.example.org/blog",
          followersCount: 120,
          postsCount: 45,
        });
      }
      if (url.includes("hacker-news.firebaseio.com")) {
        return jsonResp(null, 200);
      }
      return jsonResp({}, 404);
    };

    const res = await lookupHandle("@ada", {
      platforms: ["github", "bluesky", "hackernews"],
      fetch: mockFetch,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.data.profilesFound, 2);
    assert.equal(res.candidates.length, 2);
    assert.equal(res.data.crossLinkHints.length, 1);
    assert.equal(res.data.crossLinkHints[0]?.sharedDomain, "ada.example.org");
  });
});

describe("lookupEmail", () => {
  it("classifies disposable and role emails and parses Gravatar/OpenPGP", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("gravatar.com/") && url.endsWith(".json")) {
        return jsonResp({
          entry: [{ displayName: "Support Desk", profileUrl: "https://gravatar.com/support" }],
        });
      }
      if (url.includes("keys.openpgp.org")) {
        return new Response("", { status: 200 });
      }
      return new Response("", { status: 404 });
    };

    const res = await lookupEmail("support@mailinator.com", { fetch: mockFetch });
    assert.equal(res.data.classification.isDisposable, true);
    assert.equal(res.data.classification.isRoleAddress, true);
    assert.equal(res.data.gravatar?.profileFound, true);
    assert.equal(res.data.openPgp.keyFound, true);
  });
});

describe("lookupAddress", () => {
  it("returns place-only metadata with elevation and US Census tract", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("nominatim.openstreetmap.org")) {
        return jsonResp([
          {
            osm_type: "way",
            osm_id: 238241022,
            lat: "38.8976763",
            lon: "-77.0365298",
            category: "building",
            type: "yes",
            display_name: "White House, 1600, Pennsylvania Avenue Northwest, Washington, DC 20500, United States",
            address: { country_code: "us", postcode: "20500" },
          },
        ]);
      }
      if (url.includes("api.open-meteo.com/v1/elevation")) {
        return jsonResp({ elevation: [18] });
      }
      if (url.includes("geocoding.geo.census.gov")) {
        return jsonResp({
          result: {
            addressMatches: [
              {
                matchedAddress: "1600 PENNSYLVANIA AVE NW, WASHINGTON, DC, 20500",
                geographies: {
                  States: [{ NAME: "District of Columbia" }],
                  Counties: [{ NAME: "District of Columbia" }],
                  "Census Tracts": [{ NAME: "Census Tract 62.02" }],
                },
              },
            ],
          },
        });
      }
      if (url.includes("overpass-api.de")) {
        return jsonResp({
          elements: [{ tags: { amenity: "cafe", name: "Example Cafe" } }],
        });
      }
      return jsonResp({}, 404);
    };

    const res = await lookupAddress("1600 Pennsylvania Ave NW, Washington, DC", { fetch: mockFetch });
    assert.equal(res.status, "ok");
    assert.equal(res.data.placeOnlyPolicy, true);
    assert.equal(res.data.elevationMeters, 18);
    assert.equal(res.data.usCensus?.tract, "Census Tract 62.02");
    assert.equal(res.data.nearbyContext?.countsByCategory.cafe, 1);
  });
});

describe("escalateToDeepSearch", () => {
  it("uses public sandbox key and sandbox header when sandbox=true", async () => {
    let seenAuth = "";
    let seenSandboxHeader = "";
    let seenUrl = "";
    const mockFetch: typeof fetch = async (input, init) => {
      seenUrl = String(input);
      const h = new Headers(init?.headers);
      seenAuth = h.get("authorization") ?? "";
      seenSandboxHeader = h.get("x-deepsearch-sandbox") ?? "";
      return jsonResp({ request_id: "req_123", candidates: [] }, 200, { "x-request-id": "req_123" });
    };

    const res = await escalateToDeepSearch("company", "Ada Lovelace", {
      sandbox: true,
      fetch: mockFetch,
    });
    assert.equal(seenUrl, "https://deepsearch.app/api/v1/entity/search");
    assert.equal(seenAuth, "Bearer dsk_test_deepsearch");
    assert.equal(seenSandboxHeader, "true");
    assert.equal(res.sandbox, true);
    assert.equal(res.requestId, "req_123");
  });

  it("refuses to upload local photo paths to DeepSearch reverse image search", async () => {
    await assert.rejects(
      () => escalateToDeepSearch("photo", "/Users/someone/private.jpg", { sandbox: true }),
      /requires a public http\(s\) image URL/,
    );
  });
});
