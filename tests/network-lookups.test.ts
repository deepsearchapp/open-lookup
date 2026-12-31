import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { describe, it, type TestContext } from "node:test";
import { escalateToDeepSearch } from "../src/deepsearch/client.js";
import { lookupAddress } from "../src/lookups/address.js";
import { lookupCompany } from "../src/lookups/company.js";
import { lookupDomain } from "../src/lookups/domain.js";
import { lookupEmail } from "../src/lookups/email.js";
import { lookupHandle } from "../src/lookups/handle.js";
import { lookupVin } from "../src/lookups/vin.js";

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

type DnsMethod = "resolve4" | "resolve6" | "resolveMx" | "resolveNs" | "resolveTxt" | "resolveCaa";

/** Answers every DNS query without the network. A string is an error code. */
function mockDns(t: TestContext, answers: Partial<Record<DnsMethod, unknown[] | string>> = {}, otherwise = "ENODATA") {
  for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
    t.mock.method(Resolver.prototype, method, async () => {
      const answer = answers[method] ?? otherwise;
      if (typeof answer === "string") throw Object.assign(new Error(`query ${answer}`), { code: answer });
      return answer;
    });
  }
}

const everySource = (status: number): typeof fetch => async () => new Response("", { status });

describe("sources that give no answer", () => {
  it("does not call a handle missing when platforms could not be checked", async () => {
    const silent = await lookupHandle("ada", { fetch: everySource(429) });
    assert.equal(silent.status, "error");
    assert.match(silent.summary, /^Could not check "ada" on any platform\. Not checked: .*handle-github \(HTTP 429\)/);

    const some: typeof fetch = async (input) => new Response("null", { status: String(input).includes("reddit") ? 403 : 404 });
    const partial = await lookupHandle("ada", { platforms: ["github", "bluesky", "reddit"], fetch: some });
    assert.equal(partial.status, "partial");
    assert.match(partial.summary, /across 2 checked platform\(s\)\. Not checked: handle-reddit \(HTTP 403\)\.$/);
    assert.deepEqual(partial.data.platformsChecked, ["github", "bluesky"]);

    const checked = await lookupHandle("ada", { platforms: ["github", "bluesky"], fetch: everySource(404) });
    assert.equal(checked.status, "not_found");
    assert.match(checked.summary, /across 2 checked platform\(s\)\.$/);
  });

  it("does not count ORCID as checked for a name that is not an ORCID iD", async () => {
    const res = await lookupHandle("ada", { platforms: ["orcid"], fetch: everySource(404) });
    assert.equal(res.status, "error");
    assert.deepEqual(res.data.platformsChecked, []);
    assert.match(res.warnings.join(), /not an ORCID iD/);
  });

  it("says that a company, a vehicle or a place could not be checked", async () => {
    const company = await lookupCompany("Acme", { fetch: everySource(503) });
    assert.equal(company.status, "error");
    assert.match(company.summary, /^Could not check "Acme" in any registry\. Not checked: .*sec-edgar \(HTTP 503\)/);

    const vin = await lookupVin("1HGCM82633A004352", { fetch: everySource(503) });
    assert.equal(vin.status, "partial");
    assert.match(vin.summary, /the vehicle is unknown\. Not checked: nhtsa-vpic \(HTTP 503\)\.$/);

    const address = await lookupAddress("1 Example Street", { fetch: everySource(503) });
    assert.equal(address.status, "error");
    assert.match(address.summary, /^Could not look up "1 Example Street"\. Not checked: osm-nominatim/);
  });

  it("keeps what the domain lookup of a company could not check", async (t) => {
    mockDns(t, {}, "ETIMEOUT");
    const noRegistry: typeof fetch = async (input) => {
      const url = String(input);
      if (/sec\.gov|gleif\.org/.test(url)) return jsonResp({});
      if (url.startsWith("https://acme.example")) throw new Error("fetch failed");
      return new Response("", { status: url.includes("rdap.org") ? 429 : 404 });
    };
    const res = await lookupCompany("Acme", { domain: "acme.example", fetch: noRegistry });
    assert.equal(res.status, "partial");
    assert.match(res.summary, /^No SEC EDGAR, GLEIF LEI, or GitHub org records matched "Acme"\. Not checked: rdap \(HTTP 429\), dns \(query ETIMEOUT\)\.$/);

    const invalid = await lookupCompany("Acme", { domain: "not a domain", fetch: noRegistry });
    assert.match(invalid.warnings.join(), /Invalid domain name "not a domain"/);
  });

  it("reports a US Census match when OpenStreetMap has none", async () => {
    const census: typeof fetch = async (input) =>
      String(input).includes("census.gov")
        ? jsonResp({ result: { addressMatches: [{ matchedAddress: "1 EXAMPLE ST, SPRINGFIELD, IL, 62701" }] } })
        : jsonResp([]);
    const res = await lookupAddress("1 Example St, Springfield, IL", { fetch: census });
    assert.equal(res.status, "ok");
    assert.match(res.summary, /^US Census matched 1 EXAMPLE ST, SPRINGFIELD, IL, 62701\. No OpenStreetMap match\.$/);
  });
});

describe("lookupHandle on PyPI", () => {
  const packages = (...names: string[]) =>
    `<?xml version='1.0'?><methodResponse><params><param><value><array><data>${names
      .map((name) => `<value><array><data><value><string>Owner</string></value><value><string>${name}</string></value></data></array></value>`)
      .join("")}</data></array></value></param></params></methodResponse>`;
  const pypi = async (body: string) => {
    const seen: RequestInit[] = [];
    const answer: typeof fetch = async (_input, init) => {
      seen.push(init ?? {});
      return new Response(body, { status: 200 });
    };
    return { seen, res: await lookupHandle("ada", { platforms: ["pypi"], fetch: answer }) };
  };

  it("lists the packages of an account", async () => {
    const { res, seen } = await pypi(packages("engine", "notes", "engine"));
    assert.equal(seen[0]?.method, "POST");
    assert.match(String(seen[0]?.body), /user_packages.*<string>ada<\/string>/);
    assert.equal(res.status, "ok");
    assert.equal(res.data.profiles[0]?.metrics.packages, 2);
    assert.equal(res.evidence[0]?.method, "http-post");
  });

  it("never takes a browser check for a profile", async () => {
    assert.equal((await pypi(packages())).res.status, "not_found");
    assert.equal((await pypi("<html><title>Client Challenge</title></html>")).res.status, "error");
    assert.equal((await pypi("<methodResponse><fault>Too many requests</fault></methodResponse>")).res.status, "error");
  });
});

describe("lookupDomain", () => {
  const site = (files: Record<string, [string, string]>): typeof fetch => async (input) => {
    const { pathname } = new URL(String(input));
    const [type, body] = files[pathname] ?? ["text/html", "<!doctype html><title>Acme</title>"];
    return String(input).startsWith("https://acme.example/") || String(input) === "https://acme.example"
      ? new Response(body, { headers: { "content-type": type } })
      : new Response("", { status: 404 });
  };

  it("only reports text files that a site really has", async (t) => {
    mockDns(t);
    const none = await lookupDomain("acme.example", { fetch: site({}) });
    assert.deepEqual(
      [none.data.webSignals.hasRobotsTxt, none.data.webSignals.hasLlmsTxt, none.data.webSignals.hasSecurityTxt],
      [false, false, false],
    );
    assert.ok(!none.evidence.some(({ source }) => source.startsWith("well-known")));

    const some = await lookupDomain("acme.example", {
      fetch: site({ "/llms.txt": ["text/markdown", "# Acme"], "/robots.txt": ["text/plain", "<!DOCTYPE html>"] }),
    });
    assert.equal(some.data.webSignals.hasLlmsTxt, true);
    assert.equal(some.data.webSignals.hasRobotsTxt, false);
    assert.equal(some.evidence.find(({ source }) => source === "well-known-llms")?.method, "http-get");
  });

  it("is not_found only if RDAP and DNS answered", async (t) => {
    mockDns(t, {}, "ENOTFOUND");
    const offline: typeof fetch = async (input) => {
      if (String(input).includes("rdap.org")) return new Response("", { status: 404 });
      throw new Error("fetch failed");
    };
    assert.equal((await lookupDomain("acme.example", { fetch: offline })).status, "not_found");
    const noService: typeof fetch = async (input) => {
      if (String(input).includes("rdap.org")) return jsonResp({ errorCode: 404, title: "No RDAP service is available for this resource" }, 404);
      throw new Error("fetch failed");
    };
    const uncovered = await lookupDomain("acme.example", { fetch: noService });
    assert.equal(uncovered.status, "partial");
    assert.match(uncovered.summary, /Not checked: rdap \(no RDAP service for \.example\)\.$/);
    mockDns(t, {}, "ETIMEOUT");
    const partial = await lookupDomain("acme.example", { fetch: offline });
    assert.equal(partial.status, "partial");
    assert.match(partial.summary, /Not checked: dns \(query ETIMEOUT\)/);
    const failed = await lookupDomain("acme.example", { fetch: async () => { throw new Error("fetch failed"); } });
    assert.equal(failed.status, "error");
  });

  it("does not report a missing SPF or DMARC record when DNS gave no answer for it", async (t) => {
    mockDns(t, { resolveMx: [{ exchange: "mx.acme.example", priority: 10 }], resolveTxt: "ESERVFAIL" });
    const res = await lookupDomain("acme.example", { fetch: everySource(404) });
    assert.ok(!res.warnings.some((w) => w.includes("no SPF") || w.includes("no DMARC")));
    assert.match(res.warnings.join(), /no answer for TXT, DMARC/);
    assert.match(res.evidence.find(({ source }) => source === "dns")?.excerpt ?? "", /MX=1, NS=0, SPF=\?, DMARC=\?/);
  });

  it("gives up on DNS after the timeout", async (t) => {
    const waiting: Array<(reason: Error) => void> = [];
    for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
      t.mock.method(Resolver.prototype, method, () => new Promise((_, reject) => waiting.push(reject)));
    }
    t.mock.method(Resolver.prototype, "cancel", () => {
      for (const reject of waiting) reject(Object.assign(new Error("cancelled"), { code: "ECANCELLED" }));
    });
    const res = await lookupDomain("acme.example", { fetch: everySource(404), timeoutMs: 20 });
    assert.deepEqual(res.meta.sourcesFailed.find(({ source }) => source === "dns")?.error, "no answer in time");
  });
});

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

  it("tells a domain that refuses mail from one without MX records or without an answer", async (t) => {
    const about = async (mx: unknown[] | string) => {
      mockDns(t, { resolveMx: mx });
      const res = await lookupEmail("ada@acme.example", { fetch: everySource(404) });
      return [res.data.domainMail.hasMx, res.status, res.summary] as const;
    };
    assert.deepEqual(await about([{ exchange: "", priority: 0 }]), [
      false, "partial", "ada@acme.example: domain accepts no mail (null MX), Gravatar none, OpenPGP none.",
    ]);
    assert.deepEqual(await about("ENODATA"), [false, "partial", "ada@acme.example: no MX, Gravatar none, OpenPGP none."]);
    assert.deepEqual(await about("ETIMEOUT"), [false, "partial", "ada@acme.example: MX not checked, Gravatar none, OpenPGP none."]);
    assert.deepEqual(await about([{ exchange: "mx.acme.example", priority: 5 }]), [
      true, "ok", "ada@acme.example: MX active (mx.acme.example), Gravatar none, OpenPGP none.",
    ]);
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
