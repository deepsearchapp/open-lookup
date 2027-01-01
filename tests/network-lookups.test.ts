import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { describe, it, type TestContext } from "node:test";
import { formatLookupResult } from "../src/core/format.js";
import { attachDeepSearchEscalation, escalateToDeepSearch } from "../src/deepsearch/client.js";
import { lookupAddress } from "../src/lookups/address.js";
import { lookupCompany } from "../src/lookups/company.js";
import { lookupDomain } from "../src/lookups/domain.js";
import { lookupEmail } from "../src/lookups/email.js";
import { lookupHandle } from "../src/lookups/handle.js";
import { lookupPhone } from "../src/lookups/phone.js";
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

interface NhtsaRecords {
  decoded: Record<string, string>;
  listed: string[];
  recalls?: Record<string, string[]>;
  /** Complaints by name, as [number, start of the VIN, model NHTSA filed it under]. */
  complaints?: Record<string, Array<[number, string, string]>>;
  unanswered?: string;
}

/** Answers like NHTSA: 10 names unless asked for more, and HTTP 400 with an empty list for "nothing found". */
function nhtsa({ decoded, listed, recalls = {}, complaints = {}, unanswered }: NhtsaRecords): typeof fetch {
  return async (input) => {
    const { host, pathname, searchParams } = new URL(String(input));
    if (host === "vpic.nhtsa.dot.gov") return jsonResp({ Results: [decoded] });
    const make = searchParams.get("make") ?? "";
    const model = searchParams.get("model")?.toUpperCase() ?? "";
    const name = `${make} ${model}`;
    if (name === unanswered) return jsonResp({ message: "Service Unavailable" }, 503);
    const results = pathname.startsWith("/products/")
      ? listed.slice(0, Number(searchParams.get("max") ?? 10)).map((listedModel) => ({ model: listedModel }))
      : pathname.startsWith("/recalls/")
        ? (recalls[name] ?? []).map((NHTSACampaignNumber) => ({ NHTSACampaignNumber, Make: make, Model: model }))
        : (complaints[name] ?? []).map(([odiNumber, vin, productModel]) => ({
            odiNumber,
            vin,
            products: [{ type: "Vehicle", productMake: make, productModel }],
          }));
    return jsonResp({ Count: results.length, count: results.length, results }, results.length > 0 ? 200 : 400);
  };
}

describe("lookupVin under NHTSA's model names", () => {
  const f150 = { Make: "FORD", Model: "F-150", ModelYear: "2018", BodyCabType: "Crew/Super Crew/Crew Max" };
  const fordNames = ["ECOSPORT", "EDGE", "ESCAPE", "EXPLORER", "FIESTA", "FLEX", "FOCUS", "FUSION", "GT", "MUSTANG", "F-150", "F-150 SUPER CREW", "F-150 SUPERCAB"];

  it("learns the name from complaints about vehicles whose VIN starts the same", async () => {
    const res = await lookupVin("WDDHF8JB1GB000000", {
      fetch: nhtsa({
        decoded: { Make: "MERCEDES-BENZ", Model: "E-Class", ModelYear: "2016", Trim: "4MATIC" },
        listed: ["C-CLASS", "E-CLASS"],
        complaints: { "MERCEDES-BENZ E-CLASS": [[1, "WDDHF8JB5GB", "E350"], [2, "WDDHF6FB2GB", "E400"]] },
        recalls: {
          "MERCEDES-BENZ E350": ["19V010000", "19V787000"],
          "MERCEDES BENZ E350": ["21V539000", "19V787000"],
          "MERCEDES-BENZ E400": ["17V627000"],
        },
      }),
    });
    assert.equal(res.data.recallsCount, 3);
    assert.deepEqual(res.data.recalls.map(({ campaignNumber }) => campaignNumber), ["19V010000", "19V787000", "21V539000"]);
    assert.equal(res.data.recalls[0]?.model, "E350");
    assert.equal(res.data.complaintsCount, 1);
    assert.deepEqual(res.data.nhtsaModels, ["E350", "E-CLASS"]);
    assert.ok(res.unknowns.some((unknown) => /come from: E350, E-CLASS\. .*nhtsa\.gov\/recalls/.test(unknown)));
    assert.deepEqual(res.meta.sourcesFailed, []);
  });

  it("counts a complaint once, under all names of the vehicle", async () => {
    const res = await lookupVin("1FTEW1E53JF000000", {
      fetch: nhtsa({
        decoded: f150,
        listed: fordNames,
        complaints: {
          "FORD F-150": [[1, "1FTEW1E5XJF", "F-150"], [2, "1FTFW1ED7JF", "F-150"]],
          "FORD F-150 SUPER CREW": [[2, "1FTFW1ED7JF", "F-150"], [3, "1FTEW1E57JF", "F-150"], [4, "1FTEX1C50JF", "F-150"]],
          "FORD F-150 SUPERCAB": [[3, "1FTEW1E57JF", "F-150"], [4, "1FTEX1C50JF", "F-150"]],
        },
      }),
    });
    assert.equal(res.data.complaintsCount, 4);
    assert.match(res.summary, /0 NHTSA recall\(s\), 4 complaint\(s\)\.$/);
  });

  it("finds Dodge Rams that NHTSA files under Ram", async () => {
    const res = await lookupVin("1C6RD6FT6CS000000", {
      fetch: nhtsa({
        decoded: { Make: "DODGE", Model: "Ram", ModelYear: "2012", Series: "1500" },
        listed: ["CHARGER", "RAM 3500"],
        complaints: { "RAM 1500": [[1, "1C6RD7LT4CS", "1500"]] },
        recalls: { "RAM 1500": ["17V821000"] },
      }),
    });
    assert.equal(res.data.recallsCount, 1);
    assert.equal(res.data.complaintsCount, 1);
  });

  it("says 0 when NHTSA has nothing, and gives no number for a vehicle NHTSA does not list", async () => {
    const none = await lookupVin("KNAGU4LE3L5000000", {
      fetch: nhtsa({
        decoded: { Make: "KIA", Model: "Optima", ModelYear: "2020" },
        listed: ["OPTIMA"],
        complaints: { "KIA OPTIMA": [[1, "KNAGT4L31L5", "OPTIMA"]] },
      }),
    });
    assert.equal(none.data.recallsCount, 0);
    assert.deepEqual(none.meta.sourcesFailed, []);
    assert.deepEqual(none.warnings.filter((warning) => /which name NHTSA files/.test(warning)), []);

    const unlisted = await lookupVin("SADFJ2FN0J1000000", {
      fetch: nhtsa({
        decoded: { Make: "JAGUAR", Model: "E-PACE", ModelYear: "2018" },
        listed: ["XE", "F-PACE"],
        recalls: { "JAGUAR E-PACE": ["18V601000"] },
      }),
    });
    assert.equal(unlisted.data.recallsCount, 1);
    assert.equal(unlisted.data.complaintsCount, null);
    assert.match(unlisted.warnings.join("\n"), /could not tell which name NHTSA files the 2018 JAGUAR E-PACE under/);
  });

  it("gives no total when NHTSA leaves one of the names unanswered", async () => {
    const res = await lookupVin("1FTEW1E53JF000000", {
      fetch: nhtsa({
        decoded: f150,
        listed: fordNames,
        complaints: { "FORD F-150": [[1, "1FTEW1E5XJF", "F-150"]] },
        unanswered: "FORD F-150 SUPER CREW",
      }),
    });
    assert.equal(res.data.complaintsCount, null);
    assert.equal(res.data.complaintsSample.length, 1);
    assert.ok(res.meta.sourcesFailed.some(({ source, error }) => source === "nhtsa-complaints" && error === "HTTP 503"));
  });

  it("lists every recall, the ones with urgent advice first and then the newest", async () => {
    const recalls = Array.from({ length: 12 }, (_, index) => ({
      NHTSACampaignNumber: `${10 + index}V123000`,
      ReportReceivedDate: `05/03/20${10 + index}`,
      Consequence: "An inflator may explode.",
      parkIt: index === 2,
      parkOutSide: index === 1,
    }));
    const others = nhtsa({ decoded: { Make: "FORD", Model: "Focus", ModelYear: "2012" }, listed: ["FOCUS"] });
    const res = await lookupVin("1FAHP3K26CL000000", {
      fetch: async (input, init) =>
        String(input).includes("recallsByVehicle") ? jsonResp({ Count: 12, results: recalls }) : others(input, init),
    });
    assert.equal(res.data.recallsCount, 12);
    assert.deepEqual(
      res.data.recalls.map(({ reportDate }) => reportDate),
      [2012, 2011, 2021, 2020, 2019, 2018, 2017, 2016, 2015, 2014, 2013, 2010].map((year) => `${year}-03-05`),
    );
    const [first, second, third] = res.data.recalls;
    assert.deepEqual([first?.doNotDrive, second?.parkOutside, third?.doNotDrive, third?.parkOutside], [true, true, false, false]);
    assert.equal(first?.consequence, "An inflator may explode.");
    assert.match(res.summary, /12 NHTSA recall\(s\), 1 with the advice "Do not drive", 1 with the advice "Park outside", 0 complaint/);
    assert.ok(res.warnings.some((warning) => /not to drive .*: recall 12V123000\./.test(warning)));
    assert.ok(res.warnings.some((warning) => /away from buildings .*: recall 11V123000\./.test(warning)));
  });

  it("warns about the cars on NHTSA's Takata list, which its recall data leaves out", async () => {
    const look = (Make: string, Model: string, ModelYear: string) =>
      lookupVin("1HGCG56402A000000", {
        fetch: nhtsa({
          decoded: { Make, Model, ModelYear },
          listed: [Model.toUpperCase()],
          recalls: { [`${Make} ${Model.toUpperCase()}`]: ["19V182000"] },
        }),
      });
    const accord = await look("HONDA", "Accord", "2002");
    assert.equal(accord.data.doNotDrive, true);
    assert.match(accord.summary, /1 NHTSA recall\(s\), on NHTSA's "Do not drive" list for Takata air bags, 0 complaint/);
    assert.match(accord.warnings[0] ?? "", /^NHTSA advises owners not to drive this model until the Takata air bag is repaired: https:\/\/www\.nhtsa\.gov\//);
    assert.ok(accord.evidence.some(({ source, excerpt }) => source === "nhtsa-takata-list" && /2002 HONDA Accord/.test(excerpt ?? "")));
    assert.match((await look("TOYOTA", "Corolla Matrix", "2004")).warnings[0] ?? "", /not to drive certain cars of this model until/);

    for (const [make, model, year] of [["HONDA", "Accord", "2003"], ["TOYOTA", "Corolla", "2005"], ["NISSAN", "Armada", "2004"]] as const) {
      const other = await look(make, model, year);
      assert.equal(other.data.doNotDrive, false);
      assert.deepEqual(other.warnings, []);
    }
  });

  it("takes the advice from NHTSA's Takata list unless a recall of the air bag gives it", async () => {
    const look = (decoded: Record<string, string>, answer: () => Response) => {
      const others = nhtsa({ decoded, listed: [decoded.Model?.toUpperCase() ?? ""] });
      return lookupVin("1HGCG56402A000000", {
        fetch: async (input, init) => (String(input).includes("recallsByVehicle") ? answer() : others(input, init)),
      });
    };
    const recall = (NHTSACampaignNumber: string, parkIt: boolean) => () =>
      jsonResp({ Count: 1, results: [{ NHTSACampaignNumber, Component: "AIR BAGS:FRONTAL", parkIt }] });
    const advice = async (decoded: Record<string, string>, answer: () => Response) => {
      const { data, warnings } = await look(decoded, answer);
      return [data.doNotDrive, ...warnings.filter((warning) => warning.startsWith("NHTSA advises")).map((warning) => warning.split(/ until|\. Check/)[0])];
    };

    const ram = { Make: "DODGE", Model: "Ram", ModelYear: "2004" };
    const all = "NHTSA advises owners not to drive this model";
    const certain = "NHTSA advises owners not to drive certain cars of this model";
    assert.deepEqual(await advice({ ...ram, Series: "2500" }, recall("14V770000", false)), [true, all]);
    const flagged = await look({ ...ram, Series: "1500" }, recall("15V313000", true));
    assert.deepEqual(flagged.warnings.length, 1);
    assert.match(flagged.warnings[0] ?? "", /^NHTSA advises owners not to drive this model until it is repaired: recall 15V313000\./);
    assert.deepEqual(await advice({ ...ram, ModelYear: "2010", Series: "DS (1500)" }, () => jsonResp({ results: [] }, 400)), [true, certain]);
    assert.deepEqual(await advice({ Make: "FORD", Model: "Mustang", ModelYear: "2010" }, () => jsonResp({}, 503)), [true, all]);

    // The page names a BMW by its generation: the 2006 sedan is newer than the 2006 coupe.
    const bmw = (Model: string, ModelYear: string) => advice({ Make: "BMW", Model, ModelYear }, recall("08V384000", false));
    assert.deepEqual(await bmw("325i", "2005"), [true, certain]);
    assert.deepEqual(await bmw("325i", "2006"), [false]);
    assert.deepEqual(await bmw("330Ci", "2006"), [true, certain]);
    assert.deepEqual(await bmw("530iA", "2003"), [true, certain]);
    assert.deepEqual(await bmw("X5", "2004"), [true, certain]);
  });

  it("finds the recalls of an automatic BMW, whose decoded name ends with an A", async () => {
    const res = await lookupVin("WBADT434X3G000000", {
      fetch: nhtsa({
        decoded: { Make: "BMW", Model: "525iA", ModelYear: "2003", Series: "5-Series" },
        listed: ["5 SERIES SPORT WAGON", "M5"],
        complaints: { "BMW 525I": [[1, "WBADT43483G", "525I"]] },
        recalls: { "BMW 525I": ["15V318000", "19V015000"] },
      }),
    });
    assert.equal(res.data.recallsCount, 2);
    assert.equal(res.data.vehicle?.model, "525iA");
  });

  it("leaves the advice open when the recalls are unknown", async () => {
    const decoded = { Make: "BMW", Model: "", ModelYear: "2001" };
    const unnamed = await lookupVin("WBAB9334X1J000000", { fetch: nhtsa({ decoded, listed: [] }) });
    assert.equal(unnamed.data.doNotDrive, null);
    assert.match(unnamed.warnings.join("\n"), /does not give the model of this vehicle, so recalls and complaints were not looked up\. .*nhtsa\.gov\/recalls/);

    const focus = { Make: "FORD", Model: "Focus", ModelYear: "2012" };
    assert.equal((await lookupVin("1FAHP3K26CL000000", { fetch: nhtsa({ decoded: focus, listed: ["FOCUS"], unanswered: "FORD FOCUS" }) })).data.doNotDrive, null);
    assert.equal((await lookupVin("1FAHP3K26CL000000", { fetch: nhtsa({ decoded: focus, listed: ["FOCUS"] }) })).data.doNotDrive, false);
  });

  it("finds advice that a recall gives only in its text", async () => {
    const recalls = [
      { NHTSACampaignNumber: "24V000000", Remedy: "Dealers will update the software, free of charge." },
      { NHTSACampaignNumber: "23V155000", Remedy: "Owners are advised not to drive their vehicles until the remedy is performed.  Dealers will replace the steering gear." },
      { NHTSACampaignNumber: "12V486000", Consequence: "A fire could occur.  As a precaution, owners are advised to park outside until the recall repair has been performed." },
      // None of these tells the owner not to drive: a mode, the boxes of a form, and owners of another model.
      { NHTSACampaignNumber: "20V601000", Remedy: "Drivers are instructed to not drive in manual mode." },
      { NHTSACampaignNumber: "26V143000", Consequence: "Safety Risk: Crash Consumer Advisories: Do Not Drive Park Outside" },
      { NHTSACampaignNumber: "15V285000", Remedy: "2003-2004 Corolla and Corolla Matrix vehicles that are recalled under both 15V-043 and 15V-285 are under a Do Not Drive advisory.  Owners of these vehicles are advised not to drive their vehicles until the recall remedy has been completed." },
    ];
    const others = nhtsa({ decoded: { Make: "FORD", Model: "Bronco", ModelYear: "2022" }, listed: ["BRONCO"] });
    const res = await lookupVin("1FMEE5DP0NLA00000", {
      fetch: async (input, init) =>
        String(input).includes("recallsByVehicle") ? jsonResp({ Count: recalls.length, results: recalls }) : others(input, init),
    });
    assert.deepEqual(
      res.data.recalls.map(({ campaignNumber, doNotDrive, parkOutside }) => [campaignNumber, doNotDrive, parkOutside]),
      [
        ["23V155000", true, false],
        ["12V486000", false, true],
        ...["24V000000", "20V601000", "26V143000", "15V285000"].map((number) => [number, false, false]),
      ],
    );
    assert.equal(res.data.doNotDrive, true);
    const quotes = res.warnings.filter((warning) => warning.startsWith("Recall "));
    assert.equal(quotes.length, 2);
    assert.match(quotes[0] ?? "", /^Recall 23V155000 says: "Owners are advised not to drive their vehicles until the remedy is performed\." Check at/);
    assert.ok(!res.warnings.some((warning) => /advises owners/.test(warning)));
  });

  it("explains a complaint count that is lower than NHTSA's", async () => {
    const res = await lookupVin("1HGCM82633A000000", {
      fetch: nhtsa({
        decoded: { Make: "HONDA", Model: "Accord", ModelYear: "2003" },
        listed: ["ACCORD"],
        complaints: { "HONDA ACCORD": [[1, "1HGCM82633A", "ACCORD"], [2, "1HGCM82633A", "ACCORD"], [3, "", "HONDA"]] },
      }),
    });
    assert.equal(res.data.complaintsCount, 2);
    assert.ok(
      res.evidence.some(({ excerpt }) =>
        excerpt?.endsWith("3 NHTSA consumer complaint(s) filed under HONDA ACCORD 2003 (1 of them name another model)"),
      ),
    );
  });

  it("reads the long complaint lists of common cars", async () => {
    const complaints = Array.from({ length: 3805 }, (_, index) => ({
      odiNumber: index + 1,
      vin: "1FAHP3K26CL",
      dateComplaintFiled: "03/05/2012",
      summary: "The transmission shudders when pulling away from a stop. ".repeat(15),
      products: [{ type: "Vehicle", productMake: "FORD", productModel: "FOCUS" }],
    }));
    const others = nhtsa({ decoded: { Make: "FORD", Model: "Focus", ModelYear: "2012" }, listed: ["FOCUS"] });
    const res = await lookupVin("1FAHP3K26CL000000", {
      fetch: async (input, init) =>
        String(input).includes("complaintsByVehicle") ? jsonResp({ count: 3805, results: complaints }) : others(input, init),
    });
    assert.equal(res.data.complaintsCount, 3805);
    assert.equal(res.data.complaintsSample[0]?.filedDate, "2012-03-05");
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

describe("attachDeepSearchEscalation", () => {
  function deepSearch(answer: unknown, status = 200) {
    const asked: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (_url, init) => {
      asked.push(JSON.parse(String(init?.body)));
      return jsonResp(answer, status);
    };
    return { asked, options: { apiKey: "dsk_x", fetch: fetchMock } };
  }

  it("keeps the free result and gives the reason if DeepSearch has no answer", async () => {
    const free = await lookupPhone("+1 415 555 0100");
    const refused = await attachDeepSearchEscalation(free, deepSearch({ error: { message: "The key is invalid." } }, 401).options);
    assert.deepEqual([refused.data, refused.candidates, refused.status, refused.mode], [free.data, free.candidates, "ok", "free-public"]);
    assert.equal(refused.warnings.at(-1), "DeepSearch gave no answer. The key is invalid.");
    assert.deepEqual(refused.meta.sourcesFailed, [{ source: "deepsearch", error: "The key is invalid." }]);

    const offline = await attachDeepSearchEscalation(free, {
      apiKey: "dsk_x",
      fetch: async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); },
    });
    assert.equal(offline.warnings.at(-1), "DeepSearch gave no answer. fetch failed (ECONNREFUSED)");
  });

  it("counts as one more source in the status", async () => {
    const answers = deepSearch({ hits: [] }).options;
    const refuses = deepSearch({}, 503).options;
    const unmatched = await lookupHandle("nobody", { platforms: ["github"], fetch: async () => jsonResp({}, 404) });
    assert.equal((await attachDeepSearchEscalation(unmatched, answers)).status, "not_found");
    assert.equal((await attachDeepSearchEscalation(unmatched, refuses)).status, "partial");
    const silent = await lookupHandle("nobody", { platforms: ["github"], fetch: async () => jsonResp({}, 503) });
    assert.equal((await attachDeepSearchEscalation(silent, answers)).status, "partial");
    assert.equal((await attachDeepSearchEscalation(silent, refuses)).status, "error");
  });

  it("does not ask about input that the free lookup rejects", async () => {
    const { asked, options } = deepSearch({});
    for (const free of [await lookupVin("123"), await lookupPhone("12"), await lookupEmail("nobody"), await lookupDomain("foo")]) {
      const result = await attachDeepSearchEscalation<unknown>(free, options);
      assert.deepEqual(result.warnings, [...free.warnings, "DeepSearch was not asked, because the input is invalid."]);
    }
    assert.deepEqual(asked, []);
  });

  it("asks about the house even if OpenStreetMap only knows its street", async () => {
    const askAbout = async (typed: string, display_name: string, address = {}) => {
      const place = { display_name, address, lat: "48.86", lon: "2.29", osm_type: "way", osm_id: 1 };
      const free = await lookupAddress(typed, {
        includeNearby: false,
        fetch: async (input) => (String(input).includes("nominatim") ? jsonResp([place]) : jsonResp({}, 404)),
      });
      const { asked, options } = deepSearch({ address: {} });
      const result = await attachDeepSearchEscalation(free, options);
      assert.equal(result.deepsearch?.query, asked[0]?.address);
      return result.deepsearch?.query;
    };
    const typed = "Ziegelhof 1, 86685 Huisheim";
    assert.equal(await askAbout(typed, "Ziegelhof, Huisheim, Bayern, 86685, Deutschland"), typed);
    const tower = "Tour Eiffel, 5, Avenue Anatole France, Paris, 75007, France";
    assert.equal(await askAbout("Eiffel Tower", tower, { house_number: "5" }), tower);
  });

  it("says that an answer is incomplete", async () => {
    const free = await lookupPhone("+1 415 555 0100");
    const broken = { hits: [], events: [{ type: "status", label: "Scanning" }, { type: "error", message: "A source failed." }] };
    const failed = await attachDeepSearchEscalation(free, deepSearch(broken).options);
    assert.equal(failed.warnings.at(-1), "DeepSearch's answer is incomplete. A source failed.");
    assert.deepEqual(failed.meta.sourcesFailed, [{ source: "deepsearch", error: "A source failed." }]);
    assert.deepEqual(failed.deepsearch?.result, broken);

    const partial = { hits: [], events: [], status: "partial", warning: "Two sources are missing." };
    const shortened = await attachDeepSearchEscalation(free, deepSearch(partial).options);
    assert.equal(shortened.warnings.at(-1), "DeepSearch's answer is incomplete. Two sources are missing.");
    assert.deepEqual(shortened.meta.sourcesFailed, []);
  });

  it("is shown whole in Markdown, without the events that repeat it", async () => {
    const places = Array.from({ length: 200 }, (_, index) => ({ name: `Place ${index}`, category: "Restaurant" }));
    const answer = { address: { places }, events: [{ type: "address_section", key: "places", data: places }] };
    const result = await attachDeepSearchEscalation(await lookupPhone("+1 415 555 0100"), deepSearch(answer).options);
    const shown = formatLookupResult(result, "markdown").match(/```json\n([^]*?)\n```/)?.[1];
    assert.deepEqual(JSON.parse(shown ?? ""), { address: { places } });
    assert.deepEqual(JSON.parse(formatLookupResult(result, "json")).deepsearch.result, answer);
  });
});
